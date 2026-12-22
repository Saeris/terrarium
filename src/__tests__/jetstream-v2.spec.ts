import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { setupServer } from "msw/node";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { WebSocket as WsWebSocket } from "ws";
import { intercept } from "../intercept";
import { createJetstream, type Jetstream } from "../jetstream";
import { refusal, subscribeEvents } from "../jetstream-v2";
import { handlers } from "../msw";
import { startServer } from "../server";
import {
  createTerrarium,
  type Account,
  type SocketLike,
  type Terrarium
} from "../terrarium";
import { sandboxPorts } from "./ports";
import { PROCESS_HOOK_MS } from "./hooks";

/**
 * Bluesky's Jetstream has a second stream, `network.bsky.jetstream.subscribeEvents`, which `@bsky/jetstream` reads. An app moving to it has to find the sandbox speaking it as Bluesky's does: the lexicon's frames, a `seq` to resume from inclusively, its filters, and its refusals, which are what tell a client its cursor is too old or its query is v1's. Every way into the sandbox has to carry it, as each carries `/subscribe`.
 */

const V2 =
  "wss://jetstream2.us-east.bsky.network/xrpc/network.bsky.jetstream.subscribeEvents";
const ID = "network.bsky.jetstream.subscribeEvents";
const NOTE = "dev.terrarium.test.note";
const OTHER = "dev.terrarium.test.other";
const MICROSECONDS = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/u;

interface Frame {
  readonly $type: string;
  readonly payload: {
    readonly $type: string;
    readonly seq?: number;
    readonly did?: string;
    readonly record?: { readonly text?: string };
  };
}

interface Closed {
  readonly code: number;
  readonly reason: string;
}

/** Every frame a client gets, parsed, a way to wait for the next, and how the socket closed. */
const stream = (
  socket: SocketLike
): {
  readonly frames: Frame[];
  readonly closed: Promise<Closed>;
  next(): Promise<Frame>;
} => {
  const frames: Frame[] = [];
  const queue: Frame[] = [];
  const waiting: ((frame: Frame) => void)[] = [];

  socket.onmessage = ({ data }): void => {
    const frame = JSON.parse(data) as Frame;
    const waiter = waiting.shift();

    frames.push(frame);

    if (waiter) {
      waiter(frame);
    } else {
      queue.push(frame);
    }
  };

  return {
    frames,
    closed: new Promise((resolve) => {
      socket.onclose = resolve;
    }),
    next: async () =>
      new Promise((resolve) => {
        const queued = queue.shift();

        if (queued) {
          resolve(queued);
        } else {
          waiting.push(resolve);
        }
      })
  };
};

/** The texts of the commits among the frames. */
const texts = (frames: readonly Frame[]): (string | undefined)[] =>
  frames
    .filter(({ payload }) => payload.$type === `${ID}#commit`)
    .map(({ payload }) => payload.record?.text);

/** Lets the firehose reach Jetstream, and queued deliveries run, before asserting. */
const settle = async (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 300);
  });

/** The names of the notices a client asking from `cursor` is sent first. It asks for an account with no events, since the notice doesn't depend on which: otherwise every event since the cursor, all 10,000 of a full history, is replayed into frames only to be thrown away. */
const notices = (jetstream: Jetstream, cursor: number): string[] => {
  const sent: string[] = [];
  const connection = subscribeEvents(
    jetstream,
    new URL(`${V2}?cursor=${String(cursor)}&dids=did:plc:nobody`),
    {
      send(frame) {
        sent.push(frame);
      },
      close() {
        // Not refused.
      }
    }
  );

  connection.close();

  return sent
    .map(
      (frame) =>
        (JSON.parse(frame) as Frame & { payload: { name?: string } }).payload
    )
    .filter((payload) => payload.$type === `${ID}#info`)
    .map((payload) => payload.name ?? "");
};

/** The first message on a real (or intercepted) WebSocket, parsed, or how it closed. */
const firstOn = async (socket: WebSocket): Promise<Frame | Closed> =>
  new Promise((resolve) => {
    socket.addEventListener("message", (event: { data: unknown }) => {
      resolve(JSON.parse(String(event.data)) as Frame);
    });
    socket.addEventListener("close", ({ code, reason }) => {
      resolve({ code, reason });
    });
  });

/** What a server answers the `ws` package's upgrade with, when it won't open the socket: what `@atproto/ws-client` reads a refusal from. */
const refusedOn = async (
  url: string
): Promise<{ status: number | undefined; body: unknown }> =>
  new Promise((resolve, reject) => {
    const socket = new WsWebSocket(url);

    socket.on("unexpected-response", (_, response) => {
      void (async (): Promise<void> => {
        resolve({
          status: response.statusCode,
          body: JSON.parse((await buffer(response)).toString())
        });
        socket.terminate();
      })();
    });
    socket.on("open", () => {
      socket.terminate();
      reject(new Error("It opened."));
    });
    socket.on("error", () => {
      // Hung up on, above, before it opened.
    });
  });

describe("jetstream's v2 stream", () => {
  let terrarium: Terrarium;
  let alice: Account;
  let bob: Account;

  const subscribe = async (
    query: string
  ): Promise<ReturnType<typeof stream> & { readonly socket: SocketLike }> => {
    const socket = terrarium.connect(`${V2}?${query}`);
    const feed = stream(socket);

    await new Promise<void>((resolve) => {
      socket.onopen = (): void => {
        resolve();
      };
    });

    return { ...feed, socket };
  };

  const note = async (
    account: Account,
    text: string,
    collection = NOTE
  ): Promise<void> => {
    await terrarium.seed(account.name, [{ collection, record: { text } }]);
  };

  beforeAll(async () => {
    terrarium = await createTerrarium();
    alice = await terrarium.createAccount({ name: "alice" });
    bob = await terrarium.createAccount({ name: "bob" });
  }, PROCESS_HOOK_MS);

  afterAll(async () => {
    await terrarium.dispose();
  }, PROCESS_HOOK_MS);

  it("frames each event as the lexicon says, with the seq a client resumes from, and nothing of v1's shape", async () => {
    const feed = await subscribe(`dids=${alice.did}`);
    const arrived = feed.next();

    await note(alice, "on the stream");

    await expect(arrived).resolves.toEqual({
      $type: "message",
      payload: {
        $type: `${ID}#commit`,
        seq: expect.any(Number),
        did: alice.did,
        time: expect.stringMatching(MICROSECONDS),
        witnessedAt: expect.stringMatching(MICROSECONDS),
        rev: expect.any(String),
        operation: "create",
        collection: NOTE,
        rkey: expect.any(String),
        cid: expect.any(String),
        record: { $type: NOTE, text: "on the stream" }
      }
    });
    feed.socket.close();
  });

  // Where `@bsky/jetstream` and Contrail look for v2 unless told otherwise. Not answered, an unconfigured client went to the real network, or was refused.
  it.for(["jetstream.us-east.bsky.network", "jetstream.us-west.bsky.network"])(
    "answers at %s, where v2 clients look unless told otherwise",
    async (host) => {
      const socket = terrarium.connect(
        `wss://${host}/xrpc/${ID}?dids=${bob.did}`
      );
      const feed = stream(socket);

      await new Promise<void>((resolve) => {
        socket.onopen = (): void => {
          resolve();
        };
      });

      const arrived = feed.next();

      await note(bob, `at ${host}`);
      await expect(arrived).resolves.toMatchObject({
        payload: { record: { text: `at ${host}` } }
      });
      socket.close();
    }
  );

  it("resumes from a seq inclusively, so a client that drops misses nothing", async () => {
    const live = await subscribe(`dids=${bob.did}`);
    const first = live.next();

    await note(bob, "while connected");

    const { seq } = (await first).payload;

    live.socket.close();
    await note(bob, "while away");

    const resumed = await subscribe(`dids=${bob.did}&cursor=${String(seq)}`);

    await settle();

    expect(texts(resumed.frames)).toEqual(["while connected", "while away"]);
    resumed.socket.close();
  });

  it("refuses a seq older than what it keeps, rather than skip what was dropped", async () => {
    const feed = await subscribe("cursor=0");

    await expect(feed.closed).resolves.toEqual({
      code: 1008,
      reason: expect.stringMatching(/^CursorTooOld: /u)
    });
    expect(feed.frames).toEqual([]);
  });

  // A client can't read why its socket failed, so one that has to know, as Contrail does before it reads on from its cursor, asks first with a plain `GET`: 426 is a cursor it can open with, and `CursorTooOld` says to backfill what it missed. Answered 426 whatever the cursor, its way back from having missed events never ran in a sandbox.
  it.for([
    ["cursor=0", 400, "CursorTooOld"],
    ["cursor=-5", 400, "InvalidRequest"],
    ["cursor=1.5", 400, "InvalidRequest"],
    ["wantedDids=did:plc:x", 400, "InvalidRequest"],
    ["cursor=1", 426, undefined],
    ["cursor=", 426, undefined],
    ["kinds=commit", 426, undefined]
  ] as const)(
    "answers a plain GET with %s as it would refuse the socket, %i",
    async ([query, status, error]) => {
      const response = await terrarium.fetch(
        `${V2.replace("wss:", "https:")}?${query}`
      );

      expect(response.status).toBe(status);

      if (error !== undefined) {
        await expect(response.json()).resolves.toEqual({
          error,
          message: expect.any(String)
        });
      }
    }
  );

  it("resumes from a time, as the first event at or after it", async () => {
    const since = Date.now() * 1000;

    await note(alice, "after the time");
    await settle();

    const feed = await subscribe(`dids=${alice.did}&cursor=${String(since)}`);

    await settle();

    expect(feed.frames.map(({ payload }) => payload.$type)).toEqual([
      `${ID}#commit`
    ]);
    expect(texts(feed.frames)).toEqual(["after the time"]);
    feed.socket.close();
  });

  it("says first when a time is older than what it keeps, then resumes from the oldest it has", async () => {
    const feed = await subscribe(`dids=${alice.did}&cursor=${String(1e15)}`);

    await settle();

    const [notice, ...events] = feed.frames;

    expect(notice).toEqual({
      $type: "message",
      payload: {
        $type: `${ID}#info`,
        name: "OutdatedCursor",
        message: expect.stringContaining("resuming from seq")
      }
    });
    expect(texts(events)).toEqual(["on the stream", "after the time"]);
    feed.socket.close();
  });

  // An indexer starting with a sandbox asks for what happened a little before now, which for a sandbox started moments ago is before it started. Told its cursor is outdated, Contrail gives up on the read, so every read in a new sandbox's first seconds failed.
  it("doesn't say a time from shortly before it started is outdated, when it has dropped nothing", () => {
    const jetstream = createJetstream();

    expect(notices(jetstream, (Date.now() - 20_000) * 1000)).toEqual([]);
    // From long before it started, it may have: a sandbox started again without its state directory had events in an earlier run that it doesn't keep.
    expect(notices(jetstream, (Date.now() - 3_600_000) * 1000)).toEqual([
      "OutdatedCursor"
    ]);
  });

  // A Jetstream started again from its file, after keeping more than it keeps, has dropped what came before its oldest event. A client asking from a moment before that has missed something, however recently the sandbox started, and has to be told so to catch up some other way.
  // Writing, reading and trimming 10,001 events is real work on this thread, so the limit is its own: 0.1–0.5 s measured with two suites at once, but past Vitest's five seconds once with the machine busier still. Twenty seconds is four times that.
  it("says a time from shortly before its oldest event is outdated, once it has dropped some before a restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "terrarium-jetstream-trimmed-"));

    try {
      const file = join(dir, "jetstream.jsonl");
      const first = (Date.now() - 3_600_000) * 1000;
      // One more event than it keeps (10,000), a millisecond apart: the first is dropped when it opens the file.
      const events = Array.from({ length: 10_001 }, (_, index) => ({
        seq: index + 1,
        event: {
          did: "did:plc:alice",
          time_us: first + index * 1000,
          kind: "identity",
          identity: { did: "did:plc:alice", seq: index + 1, time: "" }
        }
      }));

      await writeFile(
        file,
        [{ since: first }, ...events]
          .map((line) => `${JSON.stringify(line)}\n`)
          .join("")
      );

      const jetstream = createJetstream(file);
      const oldest = first + 1000;

      expect(jetstream.history).toMatchObject({ floor: 2, since: oldest });
      expect(notices(jetstream, oldest - 20_000_000)).toEqual([
        "OutdatedCursor"
      ]);
      expect(notices(jetstream, oldest)).toEqual([]);

      // By seq, the one it dropped is refused, naming the oldest it can resume from, and that one isn't.
      const tooOld = refusal(jetstream, new URL(`${V2}?cursor=1`));

      expect(tooOld?.status).toBe(400);
      await expect(tooOld?.json()).resolves.toEqual({
        error: "CursorTooOld",
        message: "The oldest event kept is seq 2."
      });
      expect(refusal(jetstream, new URL(`${V2}?cursor=2`))).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 20_000);

  it("says first when a seq hasn't happened yet, then carries on live", async () => {
    const feed = await subscribe(`dids=${alice.did}&cursor=${String(1e14)}`);
    const notice = await feed.next();
    const arrived = feed.next();

    await note(alice, "live");

    expect(notice.payload).toMatchObject({
      $type: `${ID}#info`,
      name: "FutureCursor"
    });
    await expect(arrived).resolves.toMatchObject({
      payload: { record: { text: "live" } }
    });
    feed.socket.close();
  });

  it("filters by kind, account and collection, the collections narrowing only commits", async () => {
    const commits = await subscribe(
      `kinds=commit&dids=${alice.did}&collections=${NOTE}`
    );
    const everything = await subscribe(`dids=${alice.did}&collections=${NOTE}`);

    await note(alice, "elsewhere", OTHER);
    await note(alice, "wanted");

    // Alice's PDS tells the network her identity changed, as it does after a handle change.
    const session = (await (
      await terrarium.fetch(
        new Request(`${alice.endpoint}/xrpc/com.atproto.server.createSession`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            identifier: alice.did,
            password: alice.password
          })
        })
      )
    ).json()) as { accessJwt: string };

    await terrarium.fetch(
      new Request(
        `${alice.endpoint}/xrpc/gg.mk.experimental.emitIdentityEvent`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${session.accessJwt}` }
        }
      )
    );
    await settle();

    expect(commits.frames.map(({ payload }) => payload.$type)).toEqual([
      `${ID}#commit`
    ]);
    expect(texts(commits.frames)).toEqual(["wanted"]);
    // A collections filter narrows commits, and lets every other kind through.
    expect(everything.frames.map(({ payload }) => payload.$type)).toEqual([
      `${ID}#commit`,
      `${ID}#identity`
    ]);
    expect(everything.frames[1]?.payload).toMatchObject({
      did: alice.did,
      identity: { did: alice.did, seq: expect.any(Number) }
    });
    commits.socket.close();
    everything.socket.close();
  });

  it.each([
    [
      "v1's names",
      `wantedDids=did:plc:x`,
      "InvalidRequest: v2 takes dids, not wantedDids."
    ],
    ["an unknown kind", "kinds=likes", "InvalidRequest: likes isn't a kind"],
    [
      "collections with kinds that leave commits out",
      `kinds=identity&collections=${NOTE}`,
      "InvalidRequest: collections"
    ],
    ["compression", "zstdDictionary=1", "UnknownZstdDictionary"]
  ])("refuses %s, saying so", async (_, query, reason) => {
    const feed = await subscribe(query);

    await expect(feed.closed).resolves.toEqual({
      code: 1008,
      reason: expect.stringContaining(reason)
    });
  });

  it("ends the stream when the client sends anything, being server-push only", async () => {
    const feed = await subscribe(`dids=${alice.did}`);

    feed.socket.send(JSON.stringify({ type: "options_update" }));

    await expect(feed.closed).resolves.toMatchObject({ code: 1008 });
  });

  it("is at Bluesky's address under Mock Service Worker", async () => {
    const server = setupServer(...handlers(terrarium));

    server.listen();

    try {
      const since = Date.now() * 1000;

      await note(alice, "through MSW");
      await settle();

      const socket = new WebSocket(
        `${V2}?dids=${alice.did}&cursor=${String(since)}`
      );

      await expect(firstOn(socket)).resolves.toMatchObject({
        payload: { $type: `${ID}#commit`, record: { text: "through MSW" } }
      });
      socket.close();
    } finally {
      server.close();
    }
  });

  it("is at Bluesky's address for a process pointed at a running sandbox, refusals and all", async () => {
    const server = await startServer(await sandboxPorts());
    const interception = await intercept({
      control: server.url,
      unowned: "network"
    });

    try {
      const dave = await server.terrarium.createAccount({ name: "dave" });
      const since = Date.now() * 1000;

      await server.terrarium.seed("dave", [
        { collection: NOTE, record: { text: "through the port" } }
      ]);
      await settle();

      const socket = new WebSocket(
        `${V2}?dids=${dave.did}&cursor=${String(since)}`
      );

      await expect(firstOn(socket)).resolves.toMatchObject({
        payload: { $type: `${ID}#commit`, record: { text: "through the port" } }
      });
      socket.close();

      // Open before the sandbox hears of it, so closed with why, as under Mock Service Worker.
      await expect(firstOn(new WebSocket(`${V2}?cursor=0`))).resolves.toEqual({
        code: 1008,
        reason: expect.stringMatching(/^CursorTooOld: /u)
      });
      // The `ws` package's goes to the sandbox's port itself, and is refused before it opens, as on the network.
      await expect(refusedOn(`${V2}?cursor=0`)).resolves.toEqual({
        status: 400,
        body: { error: "CursorTooOld", message: expect.any(String) }
      });
    } finally {
      interception.close();
      await server.close();
    }
  }, 60_000);
});
