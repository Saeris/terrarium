import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { pidRuns } from "./lock";

/**
 * Terrarium's directories in the system's temporary one, for what's kept in memory only as far as whoever uses it can tell: PDSes' databases and blobs. Whatever makes one removes it. A process that's killed can't, so each is named for the process it belongs to, and the next to make one removes those whose process is gone.
 */

/** This machine, or container, in few letters: a pid says nothing of a process on another that shares the directory, and Windows allows a path 260 characters, most of which Miniflare's use. */
const HERE = createHash("sha256").update(hostname()).digest("hex").slice(0, 4);
const OURS = new RegExp(`^terrarium-${HERE}-(?<pid>\\d+)-\\w{6}$`, "u");

/** Remove one, if it can be. A program that outlives a kill by a moment may still have a file open, which keeps it on Windows: it's left for a sandbox to remove once this process has ended, rather than fail a dispose that has stopped everything. */
const remove = async (dir: string): Promise<void> => {
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    // As above.
  }
};

/** Remove what processes that are gone left. Only what's named as Terrarium names it, for this machine: anything else may be in use. */
const sweep = async (): Promise<void> => {
  let names: string[];

  try {
    names = await readdir(tmpdir());
  } catch {
    // Making one there says what's wrong with it.
    return;
  }

  await Promise.all(
    names.map(async (name) => {
      const pid = OURS.exec(name)?.groups?.["pid"];

      if (pid !== undefined && !pidRuns(Number(pid))) {
        await remove(join(tmpdir(), name));
      }
    })
  );
};

/** Make a temporary directory, and the way to remove it. */
export const temporaryDirectory = async (): Promise<
  AsyncDisposable & { readonly path: string }
> => {
  // Beside what's starting, not before it: how much was left mustn't hold it up.
  void sweep();

  const path = await mkdtemp(
    join(tmpdir(), `terrarium-${HERE}-${String(process.pid)}-`)
  );

  return { path, [Symbol.asyncDispose]: async () => remove(path) };
};

/** Make a Miniflare that keeps its own temporary directory inside `dir`. It asks the system for it as it's made, by a name that doesn't say whose it is, and has no setting for another: so the system's is `dir` for just that long, with nothing else running meanwhile. */
export const keptIn = <T>(dir: string, make: () => T): T => {
  const before = ["TMPDIR", "TMP", "TEMP"].map(
    (name) => [name, process.env[name]] as const
  );

  try {
    for (const [name] of before) {
      process.env[name] = dir;
    }

    return make();
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) {
        // oxlint-disable-next-line typescript/no-dynamic-delete -- a variable set to undefined is the string "undefined".
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
};
