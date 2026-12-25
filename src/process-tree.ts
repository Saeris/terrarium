import { execFile, spawn } from "node:child_process";
import { constants } from "node:os";
import { setTimeout as delay } from "node:timers/promises";

/**
 * A command and everything it starts, ended together: a shell runs it, so a signal to the one process Terrarium knows ends the shell and leaves the dev server or test runner it was waiting for.
 *
 * On POSIX the command leads a process group of its own, which a signal reaches whole. That takes it out of the terminal's foreground group, so a Ctrl+C there reaches Terrarium alone, which passes it on. Windows has no such group: `taskkill /T` follows each process to those it started, for as long as the ones between are still running.
 */

const WINDOWS = process.platform === "win32";

/** How long what's asked to stop has before it's killed. GitHub gives a job it cancels ten seconds from its first signal, and the sandbox has to close in them too. */
const GRACE_MS = 4000;

/** How long what's been killed has to be gone, which it is at once unless the system is holding on to it. */
const KILLED_MS = 1000;

/** How often to look whether a process group has emptied, which nothing tells a process that isn't its parent. */
const LOOK_MS = 50;

/** The signals Windows gives a process for what happens at its console, which gives them to everything else at the console too, the command included. */
const CONSOLE: ReadonlySet<NodeJS.Signals> = new Set([
  "SIGINT",
  "SIGBREAK",
  "SIGHUP"
]);

/** How a shell says a signal ended a process. */
export const signalled = (signal: NodeJS.Signals): number =>
  128 + constants.signals[signal];

export interface ProcessTree {
  /** The command's exit code, once it has one, or `signalled` for one a signal ended. Rejects when it couldn't be started. */
  readonly exited: Promise<number>;
  /** End whatever is left of it: asked with `signal`, then killed if it's still there after `GRACE_MS`. Settles once it's gone, or can't be made to go. */
  end(signal: NodeJS.Signals): Promise<void>;
}

/** Run `command` in a shell, on this process's own stdin, stdout and stderr. */
export const startTree = (
  command: string,
  env: NodeJS.ProcessEnv
): ProcessTree => {
  const child = spawn(command, {
    shell: true,
    stdio: "inherit",
    env,
    detached: !WINDOWS
  });
  const { pid } = child;
  const exited = new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      resolve(code ?? signalled(signal ?? "SIGKILL"));
    });
  });

  /** Send the group a signal, or with 0 only ask after it: false once nothing in it can be sent one. */
  const group = (signal: NodeJS.Signals | 0): boolean => {
    try {
      return pid !== undefined && process.kill(-pid, signal);
    } catch {
      return false;
    }
  };

  /** Whether the group has emptied within `ms`. It's never signalled again once it has: its number is free for another then. */
  const emptied = async (ms: number): Promise<boolean> => {
    const until = performance.now() + ms;

    while (group(0)) {
      if (performance.now() > until) {
        return false;
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- each look waits for the one before it to have found something there.
      await delay(LOOK_MS);
    }

    return true;
  };

  /** Whether the shell has ended within `ms`. */
  const shellEnds = async (ms: number): Promise<boolean> => {
    const waited = new AbortController();

    try {
      return await Promise.race([
        exited.then(
          () => true,
          () => true
        ),
        delay(ms, false, { signal: waited.signal })
      ]);
    } finally {
      waited.abort();
    }
  };

  return {
    exited,
    async end(signal) {
      if (!WINDOWS) {
        if (group(signal) && !(await emptied(GRACE_MS)) && group("SIGKILL")) {
          await emptied(KILLED_MS);
        }

        return;
      }

      // Until Node has seen the shell end, it holds on to it, and Windows gives its pid to nothing else.
      if (
        child.exitCode !== null ||
        child.signalCode !== null ||
        (CONSOLE.has(signal) && (await shellEnds(GRACE_MS)))
      ) {
        return;
      }

      await new Promise<void>((resolve) => {
        execFile(
          "taskkill",
          ["/T", "/F", "/PID", String(pid)],
          { timeout: GRACE_MS, windowsHide: true },
          () => {
            // Whatever it said, what matters is whether the shell is gone.
            resolve();
          }
        );
      });

      if (!(await shellEnds(KILLED_MS))) {
        child.kill();
      }
    }
  };
};
