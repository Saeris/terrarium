import type { ChildProcess } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from "vite-plus/test";
import { startGroupHost } from "../engines/group-host";
import type { GroupHostEngine } from "../engines/group-host";
import { startServer } from "../server";
import { createTerrarium, type Terrarium } from "../terrarium";
import { PROCESS_HOOK_MS } from "./hooks";
import { sandboxPorts } from "./ports";

/**
 * Test runners start sandboxes in several processes at once, and any program may take a port between Terrarium finding it free and whatever it's for listening there: `EADDRINUSE`, in one CI run of several hundred, from a sandbox nobody did anything wrong with. A port Terrarium chose has to be one it can do without. One a person named, or that an earlier run's clients know, has to be said by name instead, since Node's own error doesn't say whose it was. Here the other program is the test, which has the port before the sandbox gets to it.
 */

const { chosen } = vi.hoisted(() => ({
  /** The ports `freePort` finds, in turn, and then `always` if it's given: `undefined` is one that's really free. */
  chosen: {
    next: [] as (number | undefined)[],
    always: undefined as number | undefined
  }
}));

vi.mock(import("../free-port"), async (original) => {
  const real = await original();

  return {
    ...real,
    freePort: async () =>
      chosen.next.shift() ?? chosen.always ?? real.freePort()
  };
});

/** How long a test that starts the reference PDS may take: its first start took up to 80 s on a saturated machine (README), and one here starts it twice. */
const REFERENCE_MS = 180_000;

/** Every process started from this one, `workerd` among them. */
const children: ChildProcess[] = [];
const started = (message: unknown): void => {
  children.push((message as { process: ChildProcess }).process);
};

/** Those still running. */
const running = (): ChildProcess[] =>
  children.filter(
    ({ pid, exitCode, signalCode }) =>
      pid !== undefined && exitCode === null && signalCode === null
  );

/** Terrarium's temporary directories that belong to this process. */
const directories = async (): Promise<string[]> =>
  (await readdir(tmpdir())).filter((name) =>
    new RegExp(`^terrarium-\\w+-${String(process.pid)}-`, "u").test(name)
  );

const expectNothingLeft = async (): Promise<void> => {
  expect(running().map(({ spawnargs }) => spawnargs)).toEqual([]);
  await expect(directories()).resolves.toEqual([]);
};

/** Servers the test holds ports with. Each answers, as another sandbox's console on the same port would. */
const holders: Server[] = [];
const hold = async (port = 0): Promise<number> => {
  const server = createServer((_, response) => {
    response.end(JSON.stringify({ groupHost: "somebody else's" }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  holders.push(server);

  return (server.address() as AddressInfo).port;
};

const release = async (): Promise<void> => {
  await Promise.all(
    holders.splice(0).map(
      async (server) =>
        new Promise((resolve) => {
          server.close(resolve);
          server.closeAllConnections();
        })
    )
  );
};

/** What a start that has to fail says. */
const failure = async (
  starting: Promise<AsyncDisposable | GroupHostEngine>
): Promise<string> => {
  try {
    const engine = await starting;

    await ("dispose" in engine
      ? engine.dispose()
      : engine[Symbol.asyncDispose]());

    return "it started";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

/** What says a port is taken, and that `source` is where it's from. */
const taken = (port: number, source: string): string =>
  `Port ${String(port)}, which comes from ${source}, is already in use (EADDRINUSE). Another sandbox may be running`;

const portOf = (url: string | undefined): number =>
  Number(new URL(url ?? "").port);

/** A process standing for a group host that's a command, or its console, saying what it was given. */
const PROCESS = [
  process.execPath,
  fileURLToPath(new URL("./fixtures/group-host/process.js", import.meta.url))
];
const worker = {
  script: fileURLToPath(
    new URL("./fixtures/group-host/index.js", import.meta.url)
  ),
  compatibilityDate: "2026-09-01",
  durableObjects: { COUNT: "Count" },
  r2Buckets: ["FILES"],
  secrets: ["KEY"]
};

/** What the console says it was given. */
const consoleSays = async (
  engine: GroupHostEngine
): Promise<{ groupHost: string }> =>
  (await (
    await engine.console?.(new Request("https://groups.internal/"))
  )?.json()) as { groupHost: string };

describe("a port something else takes first", () => {
  beforeAll(() => {
    subscribe("child_process", started);
  });

  afterEach(async () => {
    chosen.next = [];
    chosen.always = undefined;
    await release();
  });

  afterAll(() => {
    unsubscribe("child_process", started);
  });

  describe("a group host", () => {
    let terrarium: Terrarium;

    /** The starts the event log says were made again, and why. There may be more than the test made happen: the port one moves to is only found free, so another test file's process may take that as well. */
    const again = async (): Promise<string[]> =>
      (await terrarium.events.list({ kinds: ["lifecycle"] })).flatMap((event) =>
        event.kind === "lifecycle" &&
        event.data.message?.includes("started again on another") === true
          ? [`${event.from ?? ""}: ${event.data.message}`]
          : []
      );

    /** That `component` was started again because of the port the test held. */
    const movedFrom = (component: string, port: number): string =>
      `${component}: Something else took port ${String(port)} first, so it's started again on another.`;

    beforeEach(async () => {
      terrarium = await createTerrarium();
    });

    afterEach(async () => {
      await terrarium.dispose();
      await expectNothingLeft();
    });

    // The console is told where the host will be before the host listens, so a host that moves takes its console with it, or members approve apps on a console that reaches some other program.
    it(
      "starts on another with its console, which reaches it there, and leaves nothing of the first try",
      async () => {
        const held = await hold();

        chosen.next = [held];

        const engine = await startGroupHost(terrarium, {
          command: PROCESS,
          console: PROCESS
        });

        try {
          expect(portOf(engine.origin)).not.toBe(held);
          await expect(consoleSays(engine)).resolves.toMatchObject({
            groupHost: engine.origin
          });
          expect(running()).toHaveLength(2);
          await expect(directories()).resolves.toHaveLength(1);
          await expect(again()).resolves.toContain(
            movedFrom("host:groups", held)
          );
        } finally {
          await engine.dispose();
        }
      },
      PROCESS_HOOK_MS
    );

    // Nothing says which program answers at a port. One that has the console's answers at once, before the console finds it can't, and taken for it, the sandbox would send people signing in to somebody else's console.
    it(
      "starts its console on another, rather than take what answers there for it",
      async () => {
        const held = await hold();

        chosen.next = [undefined, held];

        const engine = await startGroupHost(terrarium, {
          command: PROCESS,
          // Late, so that the other program's answer always comes first.
          console: [...PROCESS, "--late"]
        });

        try {
          await expect(consoleSays(engine)).resolves.toMatchObject({
            groupHost: engine.origin
          });
          expect(engine.runtimes.map(portOf)).not.toContain(held);
          expect(running()).toHaveLength(2);
          await expect(again()).resolves.toContain(
            movedFrom("console:groups", held)
          );
        } finally {
          await engine.dispose();
        }
      },
      PROCESS_HOOK_MS
    );

    // Something else is wrong when every port is taken, and trying for ever would hide it behind a hang.
    it(
      "gives up after five, saying which",
      async () => {
        const held = await hold();

        chosen.always = held;

        await expect(
          failure(startGroupHost(terrarium, { command: PROCESS }))
        ).resolves.toContain(
          `Every port Terrarium chose for it was already in use (EADDRINUSE): ${Array.from({ length: 5 }, () => String(held)).join(", ")}.`
        );
        expect(running()).toEqual([]);
      },
      PROCESS_HOOK_MS
    );

    // Somebody else is told that port, a firewall rule or a client: moved, the host would be where nothing looks for it.
    it.each([
      { option: "port", of: { command: PROCESS, console: PROCESS } },
      { option: "port", of: { worker } },
      { option: "consolePort", of: { command: PROCESS, console: PROCESS } },
      { option: "consolePort", of: { worker, console: PROCESS } },
      { option: "proxyPort", of: { command: PROCESS } }
    ])(
      "says that `$option` is taken, rather than move it",
      async ({ option, of }) => {
        const held = await hold();

        await expect(
          failure(startGroupHost(terrarium, { ...of, [option]: held }))
        ).resolves.toContain(
          taken(held, `\`groupHost.${option}\` (host:groups)`)
        );
        expect(running()).toEqual([]);
      },
      PROCESS_HOOK_MS
    );
  });

  describe("a server", () => {
    let dir: string;

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "terrarium-taken-ports-"));
    });

    afterEach(async () => {
      await expectNothingLeft();
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    });

    const kept = async (): Promise<string> =>
      readFile(join(dir, "terrarium.json"), "utf8");

    // Four listeners, all in this process, each on a port the options give or that follows from `port`: Node's error names a number that may be in no file the person has.
    it.each([
      { which: "port", source: "`port` (`--port`)" },
      { which: "plc", source: "`ports.plc`" },
      { which: "jetstream", source: "`ports.jetstream`" },
      { which: "proxy", source: "`ports.proxy`" }
    ] as const)("says that $source is taken", async ({ which, source }) => {
      const { port, ports } = await sandboxPorts();
      const held = await hold(which === "port" ? port : ports[which]);

      await expect(failure(startServer({ port, ports }))).resolves.toContain(
        taken(held, source)
      );
    });

    it("says a port that follows from `port` comes from there", async () => {
      const { port, ports } = await sandboxPorts();
      const held = await hold(ports.jetstream);

      await expect(failure(startServer({ port }))).resolves.toContain(
        taken(held, "`port` (`--port`) plus 4")
      );
    });

    // Only the first of the PDS ports is anybody's choice but Terrarium's. The rest are counted up from it, over whatever is there: the next service's port, in a list of free ones a CI job found one by one.
    it(
      "gives a new account the next PDS port that's free, each its own, and keeps it",
      async () => {
        const options = { dir, ...(await sandboxPorts()) };
        const { pds } = options.ports;

        await hold(pds + 1);

        {
          await using server = await startServer(options);
          const { terrarium } = server;
          const alice = await terrarium.createAccount({ name: "alice" });
          // At once, so one moves on while the other is being given its own.
          const others = await Promise.all(
            ["bob", "carol"].map(async (name) =>
              terrarium.createAccount({ name })
            )
          );
          const last = await terrarium.createAccount({ name: "dave" });

          expect(
            [alice, ...others, last].map(({ local }) => portOf(local) - pds)
          ).toEqual([0, 3, 2, 4]);
          expect(running()).toHaveLength(4);

          for (const { did, local } of terrarium.accounts()) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- one after another, each said by name if it isn't there.
            const response = await fetch(
              `${local ?? ""}/xrpc/com.atproto.repo.describeRepo?repo=${did}`
            );

            // oxlint-disable-next-line eslint/no-await-in-loop -- likewise.
            await expect(response.json()).resolves.toMatchObject({ did });
          }
        }

        await release();

        const before = await kept();
        const held = await hold(pds + 3);

        // Where clients of the run before look for it.
        await expect(failure(startServer(options))).resolves.toContain(
          `Terrarium couldn't start pds:bob: ${taken(held, `an earlier run, in ${join(dir, "terrarium.json")}`)}`
        );
        await expect(kept()).resolves.toBe(before);
      },
      PROCESS_HOOK_MS * 2
    );

    it(
      "says that `ports.pds` is taken, and makes the account once it isn't",
      async () => {
        const options = { dir, ...(await sandboxPorts()) };
        const held = await hold(options.ports.pds);

        await using server = await startServer(options);
        const { terrarium } = server;

        await expect(
          terrarium.createAccount({ name: "alice" })
        ).rejects.toThrow(taken(held, "`ports.pds`"));
        expect(running()).toEqual([]);
        await release();
        await expect(
          terrarium.createAccount({ name: "alice" })
        ).resolves.toMatchObject({ local: `http://127.0.0.1:${String(held)}` });
      },
      PROCESS_HOOK_MS
    );

    it(
      "gives a new reference PDS the next PDS port that's free, and keeps it",
      async () => {
        const options = { dir, ...(await sandboxPorts()) };
        const { pds } = options.ports;

        await hold(pds + 1);

        {
          await using server = await startServer(options);
          const { terrarium } = server;

          await terrarium.createAccount({ name: "alice" });

          const rae = await terrarium.createAccount({
            name: "rae",
            engine: "reference"
          });

          expect(portOf(rae.local)).toBe(pds + 2);
          expect(portOf(terrarium.referencePdses()[0]?.local)).toBe(pds + 2);
          // Alice's and the reference PDS's second.
          expect(running()).toHaveLength(2);
          await expect(
            fetch(`${rae.local ?? ""}/xrpc/_health`)
          ).resolves.toMatchObject({ ok: true });
        }

        const held = await hold(pds + 2);

        await expect(failure(startServer(options))).resolves.toContain(
          taken(held, `an earlier run, in ${join(dir, "terrarium.json")}`)
        );
      },
      REFERENCE_MS
    );

    // A sandbox on free ports, as `terrarium run` starts one in CI beside whatever else the job runs. Every port looked up beforehand is taken here by the time it's wanted, so it starts only by listening first and reading back where.
    it(
      "starts on free ports without looking for any beforehand, the second time from its directory",
      async () => {
        chosen.always = await hold();

        for (const start of ["first", "second"]) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- the second is from what the first kept.
          await using server = await startServer({ dir, port: 0 });
          const { terrarium } = server;

          if (start === "first") {
            // oxlint-disable-next-line eslint/no-await-in-loop -- likewise.
            await Promise.all([
              terrarium.createAccount({ name: "alice" }),
              terrarium.createAccount({ name: "rae", engine: "reference" })
            ]);
          }

          const [alice, rae] = ["alice", "rae"].map((name) =>
            terrarium.account(name)
          );

          // An account on a reference PDS is where that PDS is this time.
          expect(rae?.local).toBe(terrarium.referencePdses()[0]?.local);
          expect(terrarium.local).toEqual({
            plc: server.plcUrl,
            jetstream: server.jetstreamUrl
          });

          // oxlint-disable-next-line eslint/no-await-in-loop -- likewise.
          const answers = await Promise.all(
            [
              `${server.url}/health`,
              `${server.plcUrl}/${alice?.did ?? ""}`,
              `${alice?.local ?? ""}/xrpc/com.atproto.repo.describeRepo?repo=${alice?.did ?? ""}`,
              `${rae?.local ?? ""}/xrpc/com.atproto.repo.describeRepo?repo=${rae?.did ?? ""}`
            ].map(async (url) => (await fetch(url)).status)
          );

          expect(answers).toEqual([200, 200, 200, 200]);
        }
      },
      REFERENCE_MS
    );
  });
});
