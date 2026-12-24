import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { startGroupHost } from "../engines/group-host";
import { miniflareReady } from "../engines/ready";
import { createTerrarium, type Terrarium } from "../terrarium";
import { PROCESS_HOOK_MS } from "./hooks";

/**
 * A group host that's a command is somebody's own program, which Terrarium waits on until it answers, as it waits on its console. One that can't start has to be an error that says what was run and what came of it: a sandbox waiting for ever for a mistyped command costs a CI job its whole time limit, six hours unless it's set, and says nothing of why.
 */

/** A process that starts, says something, and is never ready, saying which process it is. */
const SILENT = [
  process.execPath,
  "-e",
  "console.log('still loading, as process ' + process.pid); console.error('no database yet'); process.stdin.resume(); process.stdin.on('end', () => process.exit(0));"
];

/** One that answers, for a console to stand beside. */
const PROCESS = [
  process.execPath,
  fileURLToPath(new URL("./fixtures/group-host/process.js", import.meta.url))
];

/** Long enough for Node to start and say something on a machine busy with other suites, where it has taken over two seconds. */
const START = 10_000;

/** What a start that fails says. */
const failure = async (starting: Promise<unknown>): Promise<string> => {
  try {
    await starting;

    return "it started";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

/** That the process a message names isn't running any more. */
const expectGone = (message: string): void => {
  const pid = Number(/as process (?<pid>\d+)/u.exec(message)?.groups?.["pid"]);

  expect(pid).toBeGreaterThan(0);
  expect(() => process.kill(pid, 0)).toThrow();
};

describe("a group host that can't start", () => {
  let terrarium: Terrarium;

  beforeAll(async () => {
    terrarium = await createTerrarium();
  }, PROCESS_HOOK_MS);

  afterAll(async () => {
    await terrarium?.dispose();
  });

  // The commonest mistake there is, a typo in the command, has to fail the sandbox's start at once, naming the command.
  it(
    "fails a sandbox's start at once when its command is mistyped, naming it",
    async () => {
      await expect(
        failure(
          createTerrarium({
            groupHost: {
              name: "guilds",
              command: ["no-such-group-host", "run"]
            }
          })
        )
      ).resolves.toMatch(
        /host:guilds.*`no-such-group-host run` couldn't be started: .*ENOENT/su
      );
    },
    PROCESS_HOOK_MS
  );

  it(
    "says how it ended, and what it printed, when it stops before it's ready",
    async () => {
      const message = await failure(
        startGroupHost(terrarium, {
          command: [
            process.execPath,
            "-e",
            "console.log('opening'); console.error('no database'); process.exitCode = 3;"
          ]
        })
      );

      expect(message).toMatch(/stopped before it was ready \(exit 3\)/u);
      expect(message).toContain("opening");
      expect(message).toContain("no database");
    },
    PROCESS_HOOK_MS
  );

  // A host that hangs as it starts looks, from outside, like one that's slow: past its limit it's given up on, stopped, and what it said meanwhile is all there is to go on.
  it(
    "gives up on a host that never says it's listening, saying what it printed, and stops it",
    async () => {
      const message = await failure(
        startGroupHost(terrarium, { command: SILENT, readyMs: START })
      );

      expect(message).toMatch(/The group host groups/u);
      expect(message).toMatch(/wasn't ready after 10 seconds/u);
      expect(message).toContain("no database yet");
      expectGone(message);
    },
    PROCESS_HOOK_MS
  );

  it(
    "fails at once when its console's command is mistyped, naming it",
    async () => {
      await expect(
        failure(
          startGroupHost(terrarium, {
            command: PROCESS,
            console: ["no-such-console"]
          })
        )
      ).resolves.toMatch(
        /The group host groups's console.*`no-such-console` couldn't be started: .*ENOENT/su
      );
    },
    PROCESS_HOOK_MS
  );

  it(
    "gives up on a console that never answers, and stops it",
    async () => {
      const message = await failure(
        startGroupHost(terrarium, {
          command: PROCESS,
          console: SILENT,
          readyMs: START
        })
      );

      expect(message).toMatch(/console.*wasn't ready after 10 seconds/su);
      expectGone(message);
    },
    PROCESS_HOOK_MS
  );
});

describe("a Miniflare that never becomes ready", () => {
  // Each Cirrus account and Worker group host is one, and Miniflare waits for ever both for a `workerd` that hangs as it starts and to stop it, so neither wait can be trusted to end.
  it("is given up on, though it can't be stopped either", async () => {
    const hung = Promise.withResolvers<never>().promise;

    await expect(
      miniflareReady(
        { ready: hung, dispose: async () => hung },
        10,
        () => "Cirrus wasn't ready."
      )
    ).rejects.toThrow("Cirrus wasn't ready.");
  }, 20_000);
});
