import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import * as v from "valibot";
import { codeOf } from "./files";

/**
 * A state directory is one sandbox's at a time. Each holds all of its state in memory and writes it whole, so of two on one directory the last to save wins, and what the other made is gone with nothing said. A file in the directory names the process whose it is, made so that only one can make it, and removed when the sandbox is disposed or its process exits. One left by a process that was killed names a pid that isn't running, and is taken over.
 */

const holderSchema = v.object({
  pid: v.pipe(v.number(), v.integer(), v.minValue(1)),
  /** When the process started, in milliseconds since 1970. A pid is used again, by another process or on another machine a directory is copied to: this tells some of those apart. */
  started: v.number()
});

type Holder = v.InferOutput<typeof holderSchema>;

/** Read as this loads, before a test has any chance to put a fake clock in `Date`'s place. */
const NOW = Date.now();
const STARTED = Math.round(NOW - process.uptime() * 1000);
const BOOTED = NOW - uptime() * 1000;
/** How far apart two readings of when a process or the machine started may be: a clock is set right as a virtual machine comes up. */
const SLACK_MS = 60_000;
/** How long a lock that names nobody is given to be written, by a sandbox that has just made it. */
const WRITING_MS = 500;

/** The locks this process holds, and what each says. */
const held = new Map<string, string>();

const read = (file: string): string | undefined => {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (codeOf(error) === "ENOENT") {
      return undefined;
    }

    throw error;
  }
};

const release = (file: string): void => {
  const mine = held.get(file);

  held.delete(file);

  // Deleted with its directory, or by someone who was told they could, and perhaps another's by now.
  if (mine !== undefined && read(file) === mine) {
    rmSync(file, { force: true });
  }
};

const releaseAll = (): void => {
  for (const file of held.keys()) {
    try {
      release(file);
    } catch {
      // The process is going: the next sandbox finds its pid isn't running.
    }
  }
};

/** Make the lock, unless there is one. */
const make = (file: string, text: string): boolean => {
  try {
    writeFileSync(file, text, { flag: "wx" });

    return true;
  } catch (error) {
    if (codeOf(error) === "EEXIST") {
      return false;
    }

    throw error;
  }
};

const parse = (text: string | undefined): Holder | undefined => {
  try {
    return v.parse(holderSchema, JSON.parse(text ?? ""));
  } catch {
    return undefined;
  }
};

/** Whether there's a process with this pid. */
export const pidRuns = (pid: number): boolean => {
  try {
    // Signal 0 asks whether it's there, and sends nothing.
    process.kill(pid, 0);

    return true;
  } catch (error) {
    // Another user's process can't be signalled (`EPERM`), and is running.
    return codeOf(error) !== "ESRCH";
  }
};

/** Whether the process a lock names is still running, as far as can be told. */
const running = ({ pid, started }: Holder): boolean => {
  if (started < BOOTED - SLACK_MS) {
    return false;
  }

  // This one, or an earlier one with its pid, as a container gives the same command each time.
  if (pid === process.pid) {
    return Math.abs(started - STARTED) < 1000;
  }

  return pidRuns(pid);
};

/** Take away a lock nobody holds. It's moved aside first, and looked at there: another sandbox may have taken it over since it was read, and its own is put back. */
const clear = (file: string, stale: string | undefined): void => {
  const aside = `${file}.${randomUUID()}`;

  try {
    renameSync(file, aside);
  } catch (error) {
    if (codeOf(error) === "ENOENT") {
      return;
    }

    throw error;
  }

  if (read(aside) === stale) {
    rmSync(aside, { force: true });
  } else {
    renameSync(aside, file);
  }
};

/** Take a state directory for a sandbox, or refuse, naming the process that has it. Disposing gives it up; so does this process exiting. */
export const lockDirectory = async (dir: string): Promise<Disposable> => {
  const file = join(dir, "sandbox.lock");
  const text = JSON.stringify({
    pid: process.pid,
    started: STARTED,
    // So a sandbox knows its own from another's in the same process.
    id: randomUUID()
  });

  for (let waited = 0; !make(file, text);) {
    const there = read(file);
    const holder = parse(there);

    if (holder !== undefined && running(holder)) {
      const { pid, started } = holder;

      throw new Error(
        `Another sandbox has ${dir}: process ${String(pid)}${pid === process.pid ? ", this one" : ""}, started ${new Date(started).toISOString()}. Two on one directory would write over what each other keeps. Use that sandbox, stop it, or give this one a directory of its own. If process ${String(pid)} isn't a sandbox, delete ${file}.`
      );
    }

    if (holder === undefined && waited < WRITING_MS) {
      waited += 50;
      // oxlint-disable-next-line eslint/no-await-in-loop -- it's given time to be written, or was let go of just now.
      await sleep(50);
    } else {
      clear(file, there);
    }
  }

  if (held.size === 0) {
    process.off("exit", releaseAll);
    process.once("exit", releaseAll);
  }

  held.set(file, text);

  return {
    [Symbol.dispose]() {
      release(file);
    }
  };
};
