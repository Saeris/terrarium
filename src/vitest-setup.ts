import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import * as v from "valibot";
import type { TestProject } from "vitest/node";
import { inert } from "./inert";

/**
 * A project's dev server for its Vitest tests: `globalSetup` starts it in its sandbox before the first test, as `vite dev` does with the Terrarium plugin in its config, tells the tests where both are, and stops both after the last.
 *
 *     // test/global-setup.ts, named in Vitest's `globalSetup`
 *     import { globalSetup } from "@saeris/terrarium/vitest/setup";
 *
 *     export default globalSetup();
 *
 *     // a test
 *     const { url, control } = inject("terrarium");
 */

/** Where a test finds the dev server and its sandbox: what `inject("terrarium")` gives. */
export interface DevServer {
  /** The dev server's own address, such as `http://localhost:5173`. */
  readonly url: string;
  /** The sandbox's control API, such as `http://127.0.0.1:2580`. */
  readonly control: string;
  /** Where the dev server is inside the sandbox, such as `https://myapp.internal`, when the plugin's `app` puts it in. */
  readonly app?: string;
}

declare module "vitest" {
  export interface ProvidedContext {
    terrarium: DevServer;
  }
}

export interface GlobalSetupOptions {
  /** The Vite config with the Terrarium plugin in it, relative to `root`: the one Vite finds there when left out. */
  readonly config?: string;
  /** The project's directory, relative to the Vitest project's, which it is when left out. */
  readonly root?: string;
  /** Set in the dev server's environment, beside this process's own. */
  readonly env?: Readonly<Record<string, string>>;
  /** Directories inside `root` to delete before the dev server starts, for a run that begins from nothing: the plugin's `dir`, and wherever the app keeps what it learned from the sandbox. Left alone when a sandbox is already running, since they're in use. */
  readonly fresh?: readonly string[];
  /** What else has to happen before the first test, such as the app reading what's in the sandbox. Not done for a dev server that was already running. If it throws, the dev server is stopped and the run fails. */
  readonly ready?: (server: DevServer) => Promise<void> | void;
}

/** What the dev server's process says once it's inside the sandbox. */
const startedSchema = v.object({
  /** Tells it from what a plugin or framework in the dev server says to whatever started it. */
  terrarium: v.literal("started"),
  server: v.object({
    url: v.string(),
    control: v.string(),
    app: v.exactOptional(v.string())
  }),
  /** It was running already, so it's someone else's to stop. */
  already: v.boolean()
});

type Started = v.InferOutput<typeof startedSchema>;

/** Where the dev server's process is in its life: `starting` until it says it's in its sandbox, then `ready`, or `adopted` when that's one that was there already, whose process this one then isn't. It's `stopping` once the run is done with it, and `crashed` if it ends while the run isn't. */
type DevState = "starting" | "ready" | "adopted" | "crashed" | "stopping";
type DevStep = "ready" | "adopt" | "end" | "stop";

const DEV: {
  readonly [From in DevState]: { readonly [Step in DevStep]?: DevState };
} = {
  starting: { ready: "ready", adopt: "adopted", stop: "stopping" },
  ready: { end: "crashed", stop: "stopping" },
  adopted: { stop: "stopping" },
  crashed: { stop: "crashed" },
  stopping: {}
};

/** How long the dev server has to be inside its sandbox: as long as the slowest start the README measured, the reference PDS's 80 seconds on a saturated machine, with the app's own start and its accounts after it. */
const START_MS = 300_000;

/** How long it has to stop, inside the ten seconds Vitest gives a teardown, before it's killed. */
const STOP_MS = 8000;

/** How long what it printed last may take to arrive once it has ended. */
const SAID_MS = 1000;

/** How much of what the dev server printed goes in an error. */
const TAIL = 3000;

/** The dev server's process, built beside this module, or in `dist` when this is run from source. */
const child = (): string => {
  const found = ["./dev-server-child.mjs", "../dist/dev-server-child.mjs"]
    .map((path) => fileURLToPath(new URL(path, import.meta.url)))
    .find((path) => existsSync(path));

  if (found === undefined) {
    throw new Error(
      "dev-server-child.mjs is missing: build Terrarium with `vp pack` first."
    );
  }

  return found;
};

/** This process's environment without Vitest's own variables, with which the plugin stays out and a framework takes itself to be under test. */
const environment = (): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !name.startsWith("VITEST") && name !== "NODE_ENV"
    )
  );

/** `fresh`, in full: only ever inside the project, so a slip in a config deletes nothing else. */
const insideOf = (root: string, dirs: readonly string[]): string[] =>
  dirs.map((dir) => {
    const path = resolve(root, dir);
    const within = relative(root, path);

    if (
      within === "" ||
      /^\.\.(?:[\\/]|$)/u.test(within) ||
      isAbsolute(within)
    ) {
      throw new Error(
        `fresh: ${dir} isn't a directory inside ${root}, so it won't be deleted.`
      );
    }

    return path;
  });

/** What the dev server's process says once it's in, or a rejection when it ends or runs out of time first. */
const started = async (dev: ChildProcess): Promise<Started> => {
  const { promise, resolve: say, reject } = Promise.withResolvers<Started>();
  const late = setTimeout(() => {
    reject(new Error(`it wasn't ready in ${String(START_MS / 1000)} seconds`));
  }, START_MS);

  const hear = (message: unknown): void => {
    const said = v.safeParse(startedSchema, message);

    if (said.success) {
      say(said.output);
    }
  };

  dev.on("message", hear);
  dev.once("error", reject);
  // Once its output is all here, so an error can quote it.
  dev.once("close", (code, signal) => {
    reject(new Error(`it ended with ${String(code ?? signal)}`));
  });

  try {
    return await promise;
  } finally {
    clearTimeout(late);
    dev.off("message", hear);
  }
};

/** Have the dev server close, its sandbox with it, and wait until its process has ended. */
const stop = async (dev: ChildProcess): Promise<void> => {
  if (dev.exitCode !== null || dev.signalCode !== null) {
    return;
  }

  const ended = once(dev, "exit");
  const killing = setTimeout(() => dev.kill("SIGKILL"), STOP_MS);

  // Its process closes the dev server when it loses this one, however that happens.
  if (dev.connected) {
    dev.disconnect();
  }

  await ended;
  clearTimeout(killing);
};

/**
 * A Vitest `globalSetup` that starts the project's dev server with the Terrarium plugin, in a process of its own, waits until it's inside its sandbox, provides `terrarium` to the tests (`DevServer`), and stops both when the run ends, however it ends. With the plugin's `app`, a dev server already inside its sandbox there, such as one started by hand to watch the tests, is used as it is and left running.
 *
 *     export default globalSetup({ config: "vite.sandbox.config.ts", fresh: [".terrarium"] });
 */
export const globalSetup =
  ({
    config,
    root = ".",
    env = {},
    fresh = [],
    ready
  }: GlobalSetupOptions = {}) =>
  async (project: TestProject): Promise<() => Promise<void>> => {
    const cwd = resolve(project.config.root, root);
    const dev = fork(
      child(),
      [JSON.stringify({ config, fresh: insideOf(cwd, fresh) })],
      {
        cwd,
        env: { ...environment(), ...env },
        execArgv: [],
        stdio: ["ignore", "pipe", "pipe", "ipc"]
      }
    );
    let printed = "";
    const print = (chunk: Buffer): void => {
      printed = `${printed}${chunk.toString()}`.slice(-TAIL);
    };

    dev.stdout?.on("data", print);
    dev.stderr?.on("data", print);

    let state: DevState = "starting";
    const turn = (step: DevStep): void => {
      const next = DEV[state][step];

      if (next === undefined) {
        throw new Error(
          `terrarium: a dev server that's ${state} can't take "${step}".`
        );
      }

      state = next;
    };
    const crashed = Promise.withResolvers<Error>();
    /** Its process has ended, and what there was to say of that has been said. */
    const ended = Promise.withResolvers<undefined>();
    /** Say why it ended, unless that's as it should be, or `started`'s to say. It's told to close as soon as the tests are over, which can be while it's still falling over under the last of them. */
    const over = async (
      code: number | null,
      signal: NodeJS.Signals | null
    ): Promise<void> => {
      const used = DEV[state].end !== undefined;

      if (used) {
        turn("end");
      }

      if (used || (state === "stopping" && code !== null && code !== 0)) {
        // The last it printed, which something it started may be holding up.
        await Promise.race([
          once(dev, "close"),
          delay(SAID_MS, undefined, { ref: false })
        ]);

        const why = `the dev server ended with ${String(code ?? signal)} ${used ? "while the tests were using it" : "as the run was over"}. It printed:\n${printed}`;

        // Now, beside the tests that fail for it, whatever comes of the run.
        process.stderr.write(`terrarium: ${why}\n`);

        if (used) {
          crashed.resolve(new Error(`Terrarium's globalSetup: ${why}`));
        }
      }

      ended.resolve(undefined);
    };

    dev.once("exit", (code, signal) => void over(code, signal));

    try {
      const { server, already } = await started(dev);

      turn(already ? "adopt" : "ready");

      if (!already) {
        const crash = await Promise.race([ready?.(server), crashed.promise]);

        if (crash instanceof Error) {
          throw crash;
        }
      }

      project.provide("terrarium", server);
    } catch (error) {
      turn("stop");
      await stop(dev);

      throw new Error(
        inert(
          `Terrarium's globalSetup couldn't ready the dev server in ${cwd}: ${error instanceof Error ? error.message : String(error)}. It printed:\n${printed}`
        ),
        { cause: error }
      );
    }

    return async () => {
      turn("stop");
      await stop(dev);
      await ended.promise;

      if (state === "crashed") {
        throw await crashed.promise;
      }
    };
  };
