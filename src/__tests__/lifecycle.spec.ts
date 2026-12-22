import { existsSync } from "node:fs";
import { createServer, type Server as NetServer } from "node:net";
import { basename } from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";
import type { WebSocket } from "ws";
import { startGroupHost } from "../engines/group-host";
import type { EventLog, NewEvent } from "../events";
import { JETSTREAM_URL } from "../hosts";
import { createJetstream, type Jetstream } from "../jetstream";
import { startServer } from "../server";
import { createTerrarium } from "../terrarium";
import { PROCESS_HOOK_MS } from "./hooks";
import { sandboxPorts } from "./ports";

/**
 * A sandbox, and everything it starts, lives from its start to its `dispose`. Once disposed it has to stay that way: a call that started a PDS after it would leave a `workerd` running that nothing will stop, holding its port and keeping the test's process alive. And a start that fails part-way has to stop what it had already started, or the next start finds its ports taken.
 */

const { faked, temporary } = vi.hoisted(() => ({
  /** Reference PDSes the test stands in for, in the order they started: what each was given as its control API, and how often it was stopped. Only while `on`. */
  faked: {
    on: false,
    started: [] as { control: string; stopped: number }[]
  },
  /** Every temporary directory made, so a test can see one is gone. */
  temporary: [] as string[]
}));

vi.mock(import("node:fs/promises"), async (original) => {
  const real = await original();

  return {
    ...real,
    mkdtemp: (async (prefix: string) => {
      const made = await real.mkdtemp(prefix);

      temporary.push(made);

      return made;
    }) as typeof real.mkdtemp
  };
});

vi.mock(import("../engines/reference"), async (original) => {
  const real = await original();

  return {
    ...real,
    startReference: async (
      ...options: Parameters<typeof real.startReference>
    ): ReturnType<typeof real.startReference> => {
      if (!faked.on) {
        return real.startReference(...options);
      }

      const [{ control, port }] = options;
      const started = { control, stopped: 0 };

      faked.started.push(started);

      const first = faked.started.length === 1;

      return {
        runtime: `http://127.0.0.1:${String(port)}`,
        fetch: async () => Response.json({ did: "did:plc:reference" }),
        async upgrade() {
          // The first one's firehose won't open; the next one's opens, and is quiet.
          if (first) {
            throw new Error("Its firehose wouldn't open.");
          }

          return new EventTarget() as unknown as WebSocket;
        },
        died: Promise.withResolvers<string>().promise,
        async dispose() {
          started.stopped += 1;
        }
      };
    }
  };
});

/** A Jetstream subscription to every event. */
const EVERYTHING = { wantedDids: [], wantedCollections: [] };

type Listener = Parameters<Jetstream["subscribe"]>[1];

/** What a sandbox says when it's asked for anything once it's disposed. */
const DISPOSED = /has been disposed/u;

/** What a sandbox said of itself, in order. */
const sandboxSaid = async (events: EventLog): Promise<string[]> =>
  (await events.list({ component: "terrarium", kinds: ["lifecycle"] })).map(
    (event) => (event.kind === "lifecycle" ? event.data.state : "")
  );

const listenOn = async (port: number): Promise<NetServer> =>
  new Promise((resolve, reject) => {
    const server = createServer();

    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      resolve(server);
    });
  });

describe("a sandbox's lifetime", () => {
  // A test that holds on to a disposed sandbox, say one from an `afterAll` that already ran, has to hear so at once, not get a PDS that answers until the process exits and that nothing will ever stop.
  it("refuses everything once it's disposed, and starts nothing", async () => {
    const terrarium = await createTerrarium();

    await terrarium.dispose();

    const { seq } = terrarium.events.mark("disposed");

    await expect(terrarium.createAccount({ name: "late" })).rejects.toThrow(
      DISPOSED
    );
    await expect(
      terrarium.fetch(new Request(`${terrarium.plcUrl}/did:plc:late`))
    ).rejects.toThrow(DISPOSED);
    expect(() => terrarium.connect(JETSTREAM_URL)).toThrow(DISPOSED);
    // Still its address, so an interceptor left in place hands the request to the sandbox, which says why it won't answer, rather than to the network.
    expect(terrarium.owns(terrarium.plcUrl)).toBe(true);
    await expect(
      terrarium.events.list({ since: seq, kinds: ["lifecycle", "request"] })
    ).resolves.toEqual([]);
  });

  // `dispose()` in a test's own cleanup and `await using`, or a server's `close()` and then the sandbox's own `dispose()`, both reach it: the second must wait on the first, not stop everything a second time.
  it("is disposed once, however many times it's asked", async () => {
    const terrarium = await createTerrarium();
    const disposing = terrarium.dispose();

    expect(terrarium.dispose()).toBe(disposing);
    await disposing;
    await terrarium[Symbol.asyncDispose]();

    await expect(sandboxSaid(terrarium.events)).resolves.toEqual([
      "starting",
      "ready",
      "stopping",
      "stopped"
    ]);
  });

  // A sandbox used for one test, or one block of it, is released where its scope ends, whatever happens in it: no `try`/`finally`, and nothing left listening for the next test to trip over.
  it(
    "is released whole at the end of an `await using` scope",
    async () => {
      const { ports } = await sandboxPorts();
      let events: EventLog | undefined;
      let pds: string | undefined;

      {
        await using terrarium = await createTerrarium({ listen: true, ports });
        const alice = await terrarium.createAccount({ name: "alice" });

        events = terrarium.events;
        pds = `${alice.local ?? ""}/xrpc/com.atproto.server.describeServer`;
        await expect(fetch(pds)).resolves.toMatchObject({ ok: true });
      }

      await expect(fetch(pds)).rejects.toThrow();
      await expect(sandboxSaid(events)).resolves.toContain("stopped");
    },
    PROCESS_HOOK_MS
  );

  // A client subscribed to Jetstream when the sandbox goes has to be told, as a real socket is when its server goes, or it waits for events forever; and one that connects afterwards must not be told it's connected to a Jetstream that's gone.
  it("ends a Jetstream socket open across its dispose, and opens none after", async () => {
    const terrarium = await createTerrarium();
    const socket = terrarium.connect(JETSTREAM_URL);
    const opened = Promise.withResolvers<undefined>();
    const closed = Promise.withResolvers<{ code: number }>();

    socket.onopen = (): void => {
      opened.resolve(undefined);
    };
    socket.onclose = (event): void => {
      closed.resolve(event);
    };
    await opened.promise;
    await terrarium.dispose();

    await expect(closed.promise).resolves.toMatchObject({ code: 1001 });
    expect(() => terrarium.connect(JETSTREAM_URL)).toThrow(DISPOSED);
  });

  // The reference PDS is one process for every account on it, at one host: one whose firehose couldn't be followed has to be stopped, with the control API it reaches the sandbox through, before another is started in its place, or it runs on beside it, on the same port, with nothing left to stop it.
  it("stops a reference PDS it couldn't follow, so the next one started is the only one at its host", async () => {
    faked.on = true;

    const terrarium = await createTerrarium();

    try {
      await expect(
        terrarium.createAccount({ name: "rae", engine: "reference" })
      ).rejects.toThrow("Its firehose wouldn't open.");
      await expect(
        terrarium.createAccount({ name: "rae", engine: "reference" })
      ).resolves.toMatchObject({ did: "did:plc:reference" });

      const [first, second] = faked.started;

      expect(first?.stopped).toBe(1);
      await expect(fetch(`${first?.control ?? ""}/health`)).rejects.toThrow();
      await terrarium.dispose();
      expect([first?.stopped, second?.stopped]).toEqual([1, 1]);
    } finally {
      faked.on = false;
      await terrarium.dispose();
    }
  });
});

describe("a server's start", () => {
  // `terrarium start` on a port something else holds fails, and is often tried again at once: what it had started before the port it couldn't have must be closed, or the second try finds its own control API, PLC directory and proxy in the way.
  it(
    "closes everything it started when the next thing can't start",
    async () => {
      const ports = await sandboxPorts();
      const blocker = await listenOn(ports.ports.jetstream);

      try {
        await expect(startServer(ports)).rejects.toThrow(/EADDRINUSE/u);

        for (const url of [
          `http://127.0.0.1:${String(ports.port)}/health`,
          `http://127.0.0.1:${String(ports.ports.plc)}/_health`,
          `http://127.0.0.1:${String(ports.ports.proxy)}/`
        ]) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one port after another, each said by name when it answers.
          await expect(
            fetch(url).then(
              () => url,
              () => "closed"
            )
          ).resolves.toBe("closed");
        }
      } finally {
        blocker.close();
      }
    },
    PROCESS_HOOK_MS
  );
});

describe("a group host that's a command, starting", () => {
  // Every start that fails made a directory under the system's temporary one, which nothing else will ever remove.
  it("removes its temporary directory when its proxy can't start", async () => {
    const terrarium = await createTerrarium();
    const { port } = await sandboxPorts();
    const blocker = await listenOn(port);
    const before = temporary.length;

    try {
      await expect(
        startGroupHost(terrarium, {
          command: [process.execPath, "-e", ""],
          proxyPort: port
        })
      ).rejects.toThrow(/EADDRINUSE/u);
    } finally {
      blocker.close();
      await terrarium.dispose();
    }

    const made = temporary
      .slice(before)
      .filter((dir) => basename(dir).startsWith("terrarium-groups-"));

    expect(made).toHaveLength(1);
    expect(made.filter((dir) => existsSync(dir))).toEqual([]);
  });
});

describe("jetstream's lifetime", () => {
  // A subscriber has no other way to know Jetstream has gone: it would wait for events that never come.
  it("ends each subscriber when it closes, once, and takes no more", () => {
    const jetstream = createJetstream();
    const ended = vi.fn<() => void>();

    jetstream.subscribe(EVERYTHING, vi.fn<Listener>(), ended);
    jetstream.close();
    jetstream[Symbol.dispose]();

    expect(ended).toHaveBeenCalledOnce();
    expect(() => jetstream.subscribe(EVERYTHING, vi.fn<Listener>())).toThrow(
      /Jetstream has stopped/u
    );
  });

  // A subscription held for one block is let go where the block ends, as a test's own listener should be, so the next test's events don't reach it.
  it("lets a subscription go at the end of a `using` scope", () => {
    const said: NewEvent[] = [];
    const jetstream = createJetstream(undefined, (event) => {
      said.push(event);
    });

    {
      // oxlint-disable-next-line eslint/no-unused-vars -- held for its scope, which is what `using` is for.
      using _subscription = jetstream.subscribe(EVERYTHING, vi.fn<Listener>());
    }

    expect(
      said.map((event) => (event.kind === "jetstream" ? event.data.action : ""))
    ).toEqual(["subscribed", "unsubscribed"]);
  });
});
