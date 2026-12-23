import { rmSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { proxyOf } from "./browser";
import { provision, type TerrariumConfig } from "./config";
import { healthOf } from "./control";
import { signalled, startTree } from "./process-tree";
import { proxyEnv } from "./proxy-env";
import {
  controlAt,
  enter,
  inCi,
  isRunning,
  onFreePorts,
  type Entered
} from "./server";

/**
 * `terrarium run "<command>"`: a command, such as an app's dev server or its tests, inside the sandbox. Its Node processes are preloaded with `@saeris/terrarium/register` and pointed at the sandbox, so they reach it at the network's own addresses. A sandbox already running where it's told to look is used and left running; otherwise one is started for the command and stopped when it ends. In CI it looks only where it's told to outright, by `url`, and starts its own on free ports if it isn't: what answers at the usual address may be another job's. Either way, the sandbox has the config's accounts before the command starts.
 *
 * However it ends (the command does, its time limit, a signal, something failing in this process), nothing it started is left, and it doesn't wait long to see to that.
 */

export interface RunOptions extends TerrariumConfig {
  /** The command, as a shell runs it. */
  readonly command: string;
  /** The control API of the running sandbox it's told to use. Left out, one is looked for where this one would start, but not in CI. */
  readonly url?: string | undefined;
  /** The control API's port when it's given for this run rather than by the project's config: in CI, a sandbox starts there instead of on a free port. */
  readonly givenPort?: number | undefined;
  /** How long it may take, the sandbox's start included, in milliseconds. Without one, as long as the command does. */
  readonly timeout?: number | undefined;
  /** Send what the command's programs ask for through the sandbox's proxy, trusting its certificates, if they heed the environment: for those that aren't Node, which nothing preloads. */
  readonly proxy?: boolean | undefined;
  /** The preload, built beside this module. */
  readonly register?: URL;
}

/** The exit code of a run that reached its time limit, as `timeout` gives it. */
const TIMED_OUT = 124;

/** How long the sandbox has to close once the command has ended, before the run ends without it: a few times the two seconds the slowest was measured to take. */
const CLOSE_MS = 10_000;

/** How long it has when the run was cut short, with what the command had (`GRACE_MS` in `./process-tree`): inside the ten seconds GitHub gives a job it cancels. */
const CLOSE_CUT_MS = 4000;

/** Where a run is in its life: `starting` its sandbox, `running` its command, `ending` a command it cut short, or `stopping` its sandbox. */
type RunPhase = "starting" | "running" | "ending" | "stopping";
type RunStep = "run" | "cut" | "ended";

const RUN: {
  readonly [From in RunPhase]: { readonly [Step in RunStep]?: RunPhase };
} = {
  starting: { run: "running", cut: "stopping" },
  running: { cut: "ending", ended: "stopping" },
  ending: { ended: "stopping" },
  stopping: {}
};

/** Why a run ends before its command does. */
interface Cut {
  readonly code: number;
  /** The signal the command is asked to stop with. */
  readonly signal: NodeJS.Signals;
  /** What to say of it, for which phase it cut short. */
  readonly said?: (phase: RunPhase) => string;
}

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const;

/**
 * Hear every signal that would end this process, and be the only one to, until it's let go. Miniflare listens for them from the first Cirrus account on, which can be one the command makes, and ends the process there and then: whatever listens beside this is taken off, and what was there before is put back in the end. Miniflare stops its `workerd`s as the process exits all the same.
 */
const heed = (hear: (signal: NodeJS.Signals) => void): Disposable => {
  const before = SIGNALS.map((signal) => ({
    signal,
    listeners: process.rawListeners(signal)
  }));
  const keepOut = (
    event: string | symbol,
    listener: (...args: unknown[]) => void
  ): void => {
    if (SIGNALS.some((signal) => signal === event) && listener !== hear) {
      // It's said as the listener is added, before it's there to take off.
      queueMicrotask(() => process.off(event, listener));
    }
  };

  // This one first, so there's never a moment with none, when a signal would end the process.
  for (const { signal, listeners } of before) {
    process.on(signal, hear);

    for (const listener of listeners) {
      process.off(signal, listener);
    }
  }

  process.on("newListener", keepOut);

  return {
    [Symbol.dispose]() {
      process.off("newListener", keepOut);

      for (const { signal, listeners } of before) {
        for (const listener of listeners) {
          process.on(signal, listener);
        }

        process.off(signal, hear);
      }
    }
  };
};

/** Where everything in a sandbox a command may need the address of is. */
interface Addresses {
  readonly plc: string;
  readonly jetstream: string;
  readonly proxy: string;
  /** The certificate of the proxy's authority. */
  readonly ca: string;
}

/** The addresses of the sandbox at `url`. Rejects when its proxy, which is to `refuse` what the sandbox doesn't own, doesn't. */
const addressesOf = async (
  url: string,
  refuse: boolean
): Promise<Addresses> => {
  const [{ local }, { proxy, ca, unowned }] = await Promise.all([
    healthOf(url),
    proxyOf(url)
  ]);

  if (local === undefined) {
    throw new Error(`The sandbox at ${url} has no local ports.`);
  }

  if (refuse && unowned !== "refuse") {
    throw new Error(
      `The sandbox at ${url}, which this run didn't start, has a proxy that sends what the sandbox doesn't own to the network, so --unowned refuse can't hold for what --proxy sends through it. Start that sandbox with \`terrarium start --unowned refuse\`, or have this run start its own: leave out --url and TERRARIUM_URL, and give it --port 0.`
    );
  }

  return { ...local, proxy, ca };
};

/** Remove the files the command was given. As with the sandbox, the run ends as its command did if they can't be. */
const removeFiles = (dir: string): void => {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  } catch (error) {
    console.error(`terrarium: ${dir} couldn't be removed:`, error);
  }
};

/** Close the sandbox, if this run started it. However that goes, the run ends as its command did: it's said, not thrown, and not waited for past `ms`. */
const close = async (entered: Entered, ms: number): Promise<void> => {
  if (entered.kind === "adopted") {
    return;
  }

  const waited = new AbortController();

  try {
    const closed = await Promise.race([
      entered.server.close().then(() => true),
      delay(ms, false, { signal: waited.signal })
    ]);

    if (!closed) {
      console.error(
        `terrarium: the sandbox hadn't closed after ${String(ms / 1000)} seconds, so this ends without it.`
      );
    }
  } catch (error) {
    console.error("terrarium: the sandbox failed to close:", error);
  } finally {
    waited.abort();
  }
};

/** Run the command; resolves with the exit code for the run: the command's own, unless it was cut short. Something this process loaded may still hold it open, so whoever called ends it. */
export const run = async ({
  command,
  url,
  givenPort,
  timeout,
  unowned,
  proxy = false,
  accounts,
  groups,
  referencePdses,
  register = new URL("./register.mjs", import.meta.url),
  ...options
}: RunOptions): Promise<number> => {
  let phase: RunPhase = "starting";
  const turn = (step: RunStep): void => {
    const next = RUN[phase][step];

    if (next === undefined) {
      throw new Error(`terrarium: a run that's ${phase} can't take "${step}".`);
    }

    phase = next;
  };
  const cutting = Promise.withResolvers<Cut>();
  const cutShort = (cut: Cut): void => {
    // Ending already, in a time of its own: a second signal, as npm passes on beside the terminal's, changes nothing.
    if (RUN[phase].cut === undefined) {
      return;
    }

    if (cut.said) {
      console.error(`terrarium: ${cut.said(phase)}`);
    }

    turn("cut");
    cutting.resolve(cut);
  };
  const failed = (error: unknown): void => {
    console.error(error);
    cutShort({
      code: 1,
      signal: "SIGTERM",
      said: (was) =>
        `that failed in the sandbox's process, so ${was === "running" ? "the command was ended" : "the command wasn't run"}.`
    });
  };

  // oxlint-disable-next-line eslint/no-unused-vars -- held for its scope, which is what `using` is for.
  using _signals = heed((signal) => {
    cutShort({ code: signalled(signal), signal });
  });
  using held = new DisposableStack();

  process.on("uncaughtException", failed);
  held.defer(() => process.off("uncaughtException", failed));

  if (timeout !== undefined) {
    const limit = setTimeout(() => {
      cutShort({
        code: TIMED_OUT,
        signal: "SIGTERM",
        said: (was) =>
          `${was === "running" ? "the command was still running" : "the sandbox was still starting"} at the time limit of ${String(timeout / 1000)} seconds, so it was ended.`
      });
    }, timeout);

    held.defer(() => {
      clearTimeout(limit);
    });
  }

  const start = async (): Promise<Entered & { at: Addresses }> => {
    const ci = inCi();

    // Told to use one, it would otherwise run against another nobody asked for.
    if (ci && url !== undefined && !(await isRunning(url))) {
      throw new Error(
        `No Terrarium sandbox answers at ${url}, which --url or TERRARIUM_URL says to use. In CI, leave both out to have one started for the command.`
      );
    }

    const entered =
      ci && url === undefined
        ? await enter(undefined, {
            ...onFreePorts(options),
            unowned,
            ...(givenPort !== undefined && { port: givenPort })
          })
        : await enter(url ?? controlAt(options), { ...options, unowned });

    try {
      // Before the accounts are made: a sandbox that won't do is left as it was.
      const at = await addressesOf(entered.url, proxy && unowned === "refuse");

      await provision(entered.url, accounts, groups, referencePdses);

      return { ...entered, at };
    } catch (error) {
      await close(entered, CLOSE_MS);
      throw error;
    }
  };
  const starting = start();
  const ready = await Promise.race([
    starting,
    cutting.promise.then((cut) => ({ kind: "cut", cut }) as const)
  ]);

  if (ready.kind === "cut") {
    // Closed if it does start; the process ending meanwhile stops it as well.
    void (async (): Promise<void> => {
      try {
        await close(await starting, CLOSE_CUT_MS);
      } catch {
        // It never started.
      }
    })();

    return ready.cut.code;
  }

  // stdout is the command's: what Terrarium says goes to stderr.
  console.error(
    `terrarium: ${ready.kind === "started" ? "started a sandbox" : "using the sandbox"} at ${ready.url}`
  );

  let bound = CLOSE_MS;

  try {
    const proxied = proxy
      ? proxyEnv({ control: ready.url, unowned, ...ready.at })
      : undefined;

    if (proxied) {
      held.defer(() => {
        removeFiles(proxied.dir);
      });
    }

    const tree = startTree(command, {
      ...process.env,
      ...proxied?.env,
      TERRARIUM_URL: ready.url,
      TERRARIUM_PLC_URL: ready.at.plc,
      TERRARIUM_JETSTREAM_URL: ready.at.jetstream,
      TERRARIUM_PROXY_URL: ready.at.proxy,
      NODE_OPTIONS: [process.env["NODE_OPTIONS"], `--import ${register.href}`]
        .filter(Boolean)
        .join(" "),
      ...(unowned !== undefined && { TERRARIUM_UNOWNED: unowned })
    });

    turn("run");

    const end = await Promise.race([tree.exited, cutting.promise]);

    if (typeof end === "object") {
      bound = CLOSE_CUT_MS;
      await tree.end(end.signal);
      turn("ended");

      return end.code;
    }

    turn("ended");
    // What it left in the background would outlive the sandbox it's pointed at.
    await tree.end("SIGTERM");

    if (
      end !== 0 &&
      ready.kind === "adopted" &&
      !(await isRunning(ready.url))
    ) {
      console.error(
        `terrarium: the sandbox at ${ready.url}, which this run didn't start, stopped while the command was running.`
      );
    }

    return end;
  } finally {
    await close(ready, bound);
  }
};
