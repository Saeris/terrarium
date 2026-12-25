import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi
} from "vite-plus/test";
import type { JetstreamEvent } from "../jetstream";
import {
  createTerrarium,
  type Account,
  type SocketLike,
  type Terrarium
} from "../terrarium";
import { PROCESS_HOOK_MS } from "./hooks";

/**
 * Apps follow changes through Jetstream, so the sandbox's has to say what Bluesky's says: the same events, filtered the same way, resumable from a cursor. And it has to be able to misbehave on purpose, because a relay that falls behind or stops carrying an account is what broke Taproom's boards in production.
 */

const NOTE = "dev.terrarium.test.note";
const OTHER = "dev.terrarium.test.other";

/** Every message a client gets, parsed, as a client would. */
const listen = (
  socket: SocketLike
): { readonly events: JetstreamEvent[]; next(): Promise<JetstreamEvent> } => {
  const events: JetstreamEvent[] = [];
  let waiting: ((event: JetstreamEvent) => void) | undefined;

  socket.onmessage = ({ data }): void => {
    const event = JSON.parse(data) as JetstreamEvent;

    events.push(event);
    waiting?.(event);
    waiting = undefined;
  };

  return {
    events,
    next: async () =>
      new Promise((resolve) => {
        waiting = resolve;
      })
  };
};

const opened = async (socket: SocketLike): Promise<void> =>
  new Promise((resolve) => {
    socket.onopen = resolve;
  });

/** Lets queued deliveries run before asserting nothing arrived. */
const settle = async (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 200);
  });

describe("the sandbox's Jetstream", () => {
  let terrarium: Terrarium;
  let alice: Account;
  let bob: Account;

  const subscribe = async (query: string): Promise<SocketLike> => {
    const socket = terrarium.connect(`${terrarium.jetstreamUrl}?${query}`);

    await opened(socket);

    return socket;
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

  it("delivers a write as Jetstream's commit event, record and all", async () => {
    const socket = await subscribe(`wantedDids=${alice.did}`);
    const feed = listen(socket);
    const arrived = feed.next();

    await note(alice, "on the stream");

    await expect(arrived).resolves.toMatchObject({
      did: alice.did,
      kind: "commit",
      commit: {
        operation: "create",
        collection: NOTE,
        record: { $type: NOTE, text: "on the stream" }
      }
    });
    socket.close();
  });

  it("sends only the accounts and collections a client asked for", async () => {
    const socket = await subscribe(
      `wantedDids=${alice.did}&wantedCollections=${NOTE}`
    );
    const feed = listen(socket);

    await note(bob, "not alice");
    await note(alice, "wrong collection", OTHER);
    await note(alice, "this one");
    await settle();

    expect(
      feed.events.map((event) => event.kind === "commit" && event.commit.record)
    ).toEqual([{ $type: NOTE, text: "this one" }]);
    socket.close();
  });

  it("replays from a cursor, so a client that drops misses nothing", async () => {
    const before = listen(await subscribe(`wantedDids=${bob.did}`));
    const first = before.next();

    await note(bob, "while connected");

    const { time_us: cursor } = await first;

    await note(bob, "while away");

    const resumed = listen(
      await subscribe(`wantedDids=${bob.did}&cursor=${String(cursor + 1)}`)
    );

    await settle();

    expect(
      resumed.events.map(
        (event) => event.kind === "commit" && event.commit.record
      )
    ).toEqual([{ $type: NOTE, text: "while away" }]);
  });

  it("can stop carrying an account, as the relay did with Taproom's venue PDS, and the account's writes are simply never seen", async () => {
    const feed = listen(await subscribe(`wantedDids=${alice.did}`));

    terrarium.jetstream.ignore(alice.did);
    await note(alice, "lost to the relay");
    await settle();
    terrarium.jetstream.heed(alice.did);

    const after = feed.next();

    await note(alice, "carried again");

    await expect(after).resolves.toMatchObject({
      commit: { record: { text: "carried again" } }
    });
    expect(feed.events).toHaveLength(1);
  });

  it("can fall behind and catch up, holding events back until it resumes", async () => {
    const feed = listen(await subscribe(`wantedDids=${bob.did}`));

    terrarium.jetstream.pause();
    await note(bob, "delayed");
    await settle();

    expect(feed.events).toHaveLength(0);

    terrarium.jetstream.resume();
    await settle();

    expect(feed.events).toHaveLength(1);
  });
});

// A test listens with a function of its own, in the sandbox's own process, and one mistake in it, or an `expect` that fails, was an exception thrown into Jetstream: the listeners after it heard nothing, the rest of the commit was never kept for replaying, and what failed was the whole process rather than that test.
describe("a Jetstream listener that throws", () => {
  it(
    "is reported, and costs nobody else an event",
    async () => {
      const said = vi.spyOn(console, "error").mockReturnValue(undefined);

      onTestFinished(() => {
        said.mockRestore();
      });

      await using terrarium = await createTerrarium();
      const filter = { wantedDids: [], wantedCollections: [NOTE] };
      const keyOf = (event: JetstreamEvent): string | undefined =>
        event.kind === "commit" ? event.commit.rkey : undefined;
      const heard: (string | undefined)[] = [];
      let asked = 0;

      await terrarium.createAccount({ name: "alice" });
      terrarium.jetstream.subscribe(filter, () => {
        asked += 1;
        throw new Error("the listener's own mistake");
      });
      terrarium.jetstream.subscribe(filter, (event) => {
        heard.push(keyOf(event));
      });

      // One commit, with three operations.
      await terrarium.seed(
        "alice",
        ["one", "two", "three"].map((rkey) => ({
          collection: NOTE,
          rkey,
          record: { text: rkey }
        }))
      );
      await vi.waitFor(() => {
        expect(heard).toEqual(["one", "two", "three"]);
      });

      const replayed: (string | undefined)[] = [];

      terrarium.jetstream.subscribe({ ...filter, cursor: 0 }, (event) => {
        replayed.push(keyOf(event));
      });

      expect(replayed).toEqual(["one", "two", "three"]);
      // It goes on being sent events, as it would if it hadn't thrown.
      expect(asked).toBe(3);
      // Said where whoever runs the tests looks, and in the log beside what it was sent.
      expect(said).toHaveBeenCalledWith(
        expect.stringContaining("the listener's own mistake")
      );
      await expect(
        terrarium.events.list({ kinds: ["output"], component: "jetstream" })
      ).resolves.toContainEqual(
        expect.objectContaining({
          failed: true,
          data: {
            stream: "stderr",
            line: expect.stringContaining("the listener's own mistake")
          }
        })
      );
    },
    PROCESS_HOOK_MS
  );

  // One is told as Jetstream closes, too, before the sandbox stops its PDSes: thrown there, the PDSes ran on.
  it("doesn't keep the sandbox from being disposed when it's as it's told Jetstream has closed", async () => {
    const said = vi.spyOn(console, "error").mockReturnValue(undefined);

    onTestFinished(() => {
      said.mockRestore();
    });

    const terrarium = await createTerrarium();
    const filter = { wantedDids: [], wantedCollections: [] };
    let told = false;

    terrarium.jetstream.subscribe(filter, vi.fn<() => void>(), () => {
      throw new Error("a mistake at the end");
    });
    terrarium.jetstream.subscribe(filter, vi.fn<() => void>(), () => {
      told = true;
    });

    await terrarium.dispose();
    expect(told).toBe(true);
    expect(said).toHaveBeenCalledWith(
      expect.stringContaining("a mistake at the end")
    );
  });
});

describe("the sandbox's Jetstream, started again from its directory", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "terrarium-jetstream-restart-"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  // Bluesky's Jetstream keeps its history through a restart of its own, so an indexer resuming from its cursor, or starting a while back, still gets what happened before. Without that, an app's first read after the sandbox starts again finds nothing its accounts (or groups) wrote before, and has to be run against a fresh sandbox.
  it("still replays what happened before, with the times it happened at, and carries on from there", async () => {
    const before = await (async (): Promise<JetstreamEvent> => {
      await using first = await createTerrarium({ dir });
      const alice = await first.createAccount({ name: "alice" });
      const socket = first.connect(
        `${first.jetstreamUrl}?wantedDids=${alice.did}&wantedCollections=${NOTE}`
      );
      const feed = listen(socket);

      await opened(socket);

      const written = feed.next();

      await first.seed("alice", [
        { collection: NOTE, record: { text: "before the restart" } }
      ]);

      return await written;
    })();
    await using again = await createTerrarium({ dir });
    const socket = again.connect(
      `${again.jetstreamUrl}?wantedDids=${before.did}&wantedCollections=${NOTE}&cursor=0`
    );
    const feed = listen(socket);

    await opened(socket);
    await settle();

    expect(feed.events).toEqual([before]);

    const next = feed.next();

    await again.seed("alice", [
      { collection: NOTE, record: { text: "after the restart" } }
    ]);

    // Later than everything before it, so a cursor taken before the restart still resumes in order.
    await expect(next).resolves.toMatchObject({
      commit: { record: { text: "after the restart" } }
    });
    expect((await next).time_us).toBeGreaterThan(before.time_us);
  }, 120_000);
});
