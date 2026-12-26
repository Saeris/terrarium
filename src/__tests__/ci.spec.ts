import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
  it
} from "vite-plus/test";
import { isRunning, startServer, type Server } from "../server";
import { PROCESS_HOOK_MS } from "./hooks";
import { freePorts, sandboxPorts } from "./ports";

/**
 * Nobody is watching a CI job. One whose command hangs runs until the job's own limit, six hours by default on GitHub's runners; one that's cancelled leaves whatever it didn't end running on a self-hosted machine, holding ports the next job needs; and there, whatever answers at the usual port may be another job's, or a pull request's. So these run the built CLI as a job does, in a process of its own, and look at what's left when it has gone.
 */

const CLI = fileURLToPath(new URL("../../dist/cli.mjs", import.meta.url));
const FIXTURES = new URL("./fixtures/run/", import.meta.url);
const CONFIG = fileURLToPath(new URL("./vite.config.ts", FIXTURES));
const TREE = fileURLToPath(new URL("./tree.js", FIXTURES));
const SIGNALS = new URL("./signals.js", FIXTURES);
const WINDOWS = process.platform === "win32";

/** A run starts the CLI, a sandbox and a command, and may wait out its limits. */
const RUN_MS = 2 * PROCESS_HOOK_MS;

/** What `fixtures/run/tree.js` writes down: its sandbox, its own pid and its child's. */
interface Tree {
  control: string;
  pids: number[];
}

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
};

/** That nothing the run started is left: neither process of the command's, nor the sandbox. */
const nothingLeft = async ({ control, pids }: Tree): Promise<void> => {
  expect(pids).toHaveLength(2);
  expect(pids.filter(isAlive)).toEqual([]);
  await expect(isRunning(control)).resolves.toBe(false);
};

describe("terrarium run, as a CI job runs it", () => {
  let dir: string;
  let port: number;
  let out: string;
  let runs = 0;

  interface Run {
    readonly child: ChildProcess;
    /** Its exit code, once it and everything holding its output have gone: null when the spec had to kill it. */
    readonly code: Promise<number | null>;
    printed(): string;
    /** Send it a signal, as a CI runner does. */
    signal(name: NodeJS.Signals): void;
  }

  /** `terrarium run`, with nothing of this process's own CI or sandbox in its environment. */
  const start = (
    args: readonly string[],
    env: Readonly<Record<string, string>> = {}
  ): Run => {
    const child = fork(
      CLI,
      ["run", ...args, "--config", CONFIG, "--dir", join(dir, String(runs++))],
      {
        cwd: dir,
        env: {
          ...Object.fromEntries(
            Object.entries(process.env).filter(
              ([name]) =>
                !name.startsWith("VITEST") &&
                name !== "CI" &&
                name !== "TERRARIUM_URL"
            )
          ),
          FIXTURE_PORT: String(port),
          ...env
        },
        execArgv: WINDOWS ? ["--import", SIGNALS.href] : [],
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        timeout: PROCESS_HOOK_MS,
        killSignal: "SIGKILL"
      }
    );
    let printed = "";
    const print = (chunk: Buffer): void => {
      printed += chunk.toString();
    };

    const ended = async (): Promise<number | null> => {
      const [code]: unknown[] = await once(child, "close");

      return typeof code === "number" ? code : null;
    };

    child.stdout?.on("data", print);
    child.stderr?.on("data", print);

    return {
      child,
      code: ended(),
      printed: () => printed,
      signal: (name) => {
        if (WINDOWS) {
          child.send(name);
        } else {
          child.kill(name);
        }
      }
    };
  };

  /** That a run ends with `code`; when it doesn't, the failure says what it printed, which is all there is to say why. */
  const expectExit = async (run: Run, code: number): Promise<void> => {
    const ended = await run.code;

    expect(ended, `terrarium run printed:\n${run.printed()}`).toBe(code);
  };

  /** What the command wrote to `file`, once it has. */
  const written = async <T>(file: string, run: Run): Promise<T> => {
    await expect
      .poll(
        () => {
          if (run.child.exitCode !== null) {
            throw new Error(`terrarium run ended first: ${run.printed()}`);
          }

          return existsSync(file);
        },
        { timeout: PROCESS_HOOK_MS }
      )
      .toBe(true);

    return JSON.parse(await readFile(file, "utf8")) as T;
  };

  /** A command that writes down where its sandbox is and which accounts are there. */
  const LOOK = `
import { writeFileSync } from "node:fs";
const control = process.env.TERRARIUM_URL;
const accounts = await (await fetch(control + "/accounts")).json();
writeFileSync(process.argv[2], JSON.stringify({ control, accounts: accounts.map(({ name }) => name) }));
`;
  /** One that holds its sandbox until a file is there, or for two minutes at most, then says whether the sandbox still answers. */
  const HOLD = `
import { existsSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
const [out, until] = process.argv.slice(2);
const control = process.env.TERRARIUM_URL;
writeFileSync(out + ".up", JSON.stringify({ control }));
for (let looks = 0; looks < 2400 && !existsSync(until); looks += 1) await delay(50);
const answered = await fetch(control + "/health").then(({ ok }) => ok, () => false);
writeFileSync(out, JSON.stringify({ control, answered }));
process.exit(answered ? 0 : 1);
`;

  const script = (name: string): string => `node "${join(dir, name)}"`;

  beforeAll(async () => {
    if (!existsSync(CLI)) {
      throw new Error(`${CLI} is missing: build with \`vp pack\` first.`);
    }

    dir = await mkdtemp(join(tmpdir(), "terrarium-ci-"));
    await writeFile(join(dir, "look.mjs"), LOOK);
    await writeFile(join(dir, "hold.mjs"), HOLD);
  });

  beforeEach(async () => {
    port = await freePorts();
    out = join(dir, `out-${String(port)}.json`);
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10 });
  }, PROCESS_HOOK_MS);

  describe("ends all of what it started", () => {
    // A suite that hangs costs the job's whole limit without one of its own, and 124 is what `timeout` gives, so a script can tell it from a failed test.
    it(
      "at its time limit, and says so",
      async () => {
        const run = start([
          `node "${TREE}" "${out}" stubborn`,
          "--timeout",
          "12000"
        ]);
        const tree = await written<Tree>(out, run);

        await expectExit(run, 124);
        expect(run.printed()).toContain(
          "the command was still running at the time limit of 12 seconds"
        );
        await nothingLeft(tree);
      },
      RUN_MS
    );

    // With a Cirrus account, whose Miniflare answers a signal by ending the process there and then: the command was never told, and outlived the job.
    it.each([
      ["SIGINT", 130],
      ["SIGTERM", 143]
    ] as const)(
      "on %s, with a Cirrus account running",
      async (signal, code) => {
        const run = start([`node "${TREE}" "${out}" stubborn`], {
          FIXTURE_ACCOUNT: "alice"
        });
        const tree = await written<Tree>(out, run);
        const told = performance.now();

        run.signal(signal);

        await expectExit(run, code);
        // GitHub kills the job ten seconds after its first signal, and then nobody closes anything.
        expect(performance.now() - told).toBeLessThan(10_000);
        await nothingLeft(tree);
      },
      RUN_MS
    );

    it(
      "when something in the sandbox's process fails",
      async () => {
        const run = start([`node "${TREE}" "${out}"`], { FIXTURE_THROWS: out });
        const tree = await written<Tree>(out, run);

        await expectExit(run, 1);
        expect(run.printed()).toContain("something in the sandbox fell over");
        await nothingLeft(tree);
      },
      RUN_MS
    );
  });

  // Only POSIX has a signal a process can heed, or that ends one and is told to its parent: on Windows a process is ended outright.
  describe.skipIf(WINDOWS)("on Linux and macOS", () => {
    it(
      "lets the command finish what it does on a signal",
      async () => {
        await writeFile(
          join(dir, "tidy.mjs"),
          `import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => setTimeout(() => { writeFileSync(process.argv[2] + ".tidied", ""); process.exit(0); }, 500));
setTimeout(() => {}, 120_000);
writeFileSync(process.argv[2], "{}");`
        );

        const run = start([`${script("tidy.mjs")} "${out}"`]);

        await written(out, run);
        run.signal("SIGTERM");

        await expectExit(run, 143);
        expect(existsSync(`${out}.tidied`)).toBe(true);
      },
      RUN_MS
    );

    // An out-of-memory kill isn't a failed test.
    it(
      "exits with 128 and the signal for a command a signal ended",
      async () => {
        await expectExit(start(["kill -9 $$"]), 137);
      },
      RUN_MS
    );

    // `server & tests` ends when the tests do, and the server is nobody's then.
    it(
      "ends what the command left running in the background",
      async () => {
        const run = start([
          `node "${TREE}" "${out}" & while [ ! -f "${out}" ]; do sleep 0.1; done; exit 3`
        ]);

        await expectExit(run, 3);
        await nothingLeft(JSON.parse(await readFile(out, "utf8")) as Tree);
      },
      RUN_MS
    );
  });

  describe("exits when its command does, with its code", () => {
    it(
      "though something the config loaded keeps the process open",
      async () => {
        const run = start([`node -e "process.exit(3)"`], {
          FIXTURE_LINGERS: "1"
        });

        await expectExit(run, 3);
      },
      RUN_MS
    );

    it(
      "though the sandbox never finishes closing, which it says",
      async () => {
        const run = start([`node -e "process.exit(3)"`], {
          FIXTURE_NEVER_CLOSES: "1"
        });

        await expectExit(run, 3);
        expect(run.printed()).toContain("the sandbox hadn't closed after");
      },
      RUN_MS
    );
  });

  // The control API hands out every account's password, and takes what a suite writes: on a machine jobs share, what's at the usual port may be another job's, or put there by a pull request.
  describe("with a sandbox it didn't start at its usual address", () => {
    let other: Server;

    interface Seen {
      control: string;
      accounts: string[];
    }

    beforeEach(async () => {
      const ports = await sandboxPorts();

      ({ port } = ports);
      other = await startServer(ports);
      await other.terrarium.createAccount({ name: "stranger" });
    }, PROCESS_HOOK_MS);

    afterEach(async () => {
      await other.close();
    }, PROCESS_HOOK_MS);

    const look = async (
      args: readonly string[],
      env: Readonly<Record<string, string>>
    ): Promise<Seen> => {
      const run = start([`${script("look.mjs")} "${out}"`, ...args], {
        FIXTURE_ACCOUNT: "alice",
        ...env
      });

      await expectExit(run, 0);

      return JSON.parse(await readFile(out, "utf8")) as Seen;
    };
    const strangers = (): string[] =>
      other.terrarium.accounts().map(({ name }) => name);

    it(
      "starts its own in CI, and never touches that one",
      async () => {
        const seen = await look([], { CI: "true" });

        expect(seen.control).not.toBe(other.url);
        expect(seen.accounts).toEqual(["alice"]);
        expect(strangers()).toEqual(["stranger"]);
      },
      RUN_MS
    );

    it(
      "starts its own in CI on the --port it's given",
      async () => {
        const chosen = port + 30;
        const seen = await look(["--port", String(chosen)], { CI: "true" });

        expect(seen.control).toBe(`http://127.0.0.1:${String(chosen)}`);
        expect(strangers()).toEqual(["stranger"]);
      },
      RUN_MS
    );

    // The config names every port, and that one has them all.
    it(
      "starts its own anywhere on --port 0, all of it on free ports",
      async () => {
        const seen = await look(["--port", "0"], {});

        expect(seen.control).not.toBe(other.url);
        expect(seen.accounts).toEqual(["alice"]);
        expect(strangers()).toEqual(["stranger"]);
      },
      RUN_MS
    );

    it.each([
      ["in CI when told to by TERRARIUM_URL", { CI: "true" }, true],
      ["on a developer's machine", {}, false],
      ["where CI is said to be false", { CI: "false" }, false]
    ])(
      "uses it %s, and leaves it running",
      async (_, env: Record<string, string>, told) => {
        const seen = await look([], {
          ...env,
          ...(told && { TERRARIUM_URL: other.url })
        });

        expect(seen).toEqual({
          control: other.url,
          accounts: ["stranger", "alice"]
        });
        await expect(isRunning(other.url)).resolves.toBe(true);
      },
      RUN_MS
    );

    // The one it's told to use is somebody's to stop, and a suite that fails for that says only ECONNREFUSED.
    it(
      "says so when that one goes while its command runs",
      async () => {
        const gone = `${out}.gone`;
        const run = start([`${script("hold.mjs")} "${out}" "${gone}"`], {
          TERRARIUM_URL: other.url
        });

        await written(`${out}.up`, run);
        await other.close();
        await writeFile(gone, "");

        await expectExit(run, 1);
        expect(run.printed()).toContain(
          `the sandbox at ${other.url}, which this run didn't start, stopped while the command was running`
        );
      },
      RUN_MS
    );
  });

  it(
    "refuses, in CI, to run without the sandbox it's told to use",
    async () => {
      const nowhere = `http://127.0.0.1:${String(port + 30)}`;
      const run = start([`${script("look.mjs")} "${out}"`], {
        CI: "true",
        TERRARIUM_URL: nowhere
      });

      await expectExit(run, 1);
      expect(run.printed()).toContain(
        `No Terrarium sandbox answers at ${nowhere}`
      );
      expect(existsSync(out)).toBe(false);
    },
    RUN_MS
  );

  // Started together, one died with EADDRINUSE: given a port each, on the PLC directory's, which stayed where it was.
  it.each([
    ["on --port 0", (): string[] => ["0", "0"]],
    ["on a --port each", (): string[] => [String(port), String(port + 30)]]
  ])(
    "runs beside another started with it, %s, each to its own end",
    async (_, ports) => {
      const pair = ports().map((at, which) =>
        start(
          [
            `node -e "setTimeout(() => process.exit(${String(which + 3)}), 3000)"`,
            "--port",
            at
          ],
          { FIXTURE_UNPLACED: "1", FIXTURE_ACCOUNT: "alice" }
        )
      );

      await Promise.all(
        pair.map(async (run, which) => expectExit(run, which + 3))
      );
    },
    RUN_MS
  );

  // A monorepo's test tasks run at once: the second used the first's sandbox, and got ECONNREFUSED when that one ended. Each has its own.
  it(
    "keeps its sandbox when another run beside it ends",
    async () => {
      const [first, second] = [`${out}.first`, `${out}.second`];
      const [end, ended] = [`${out}.end`, `${out}.ended`];
      const one = start([`${script("hold.mjs")} "${first}" "${end}"`], {
        CI: "true"
      });
      const { control } = await written<Tree>(`${first}.up`, one);
      const two = start([`${script("hold.mjs")} "${second}" "${ended}"`], {
        CI: "true"
      });

      expect((await written<Tree>(`${second}.up`, two)).control).not.toBe(
        control
      );
      await writeFile(end, "");
      await expectExit(one, 0);
      await writeFile(ended, "");
      await expectExit(two, 0);
    },
    RUN_MS
  );
});
