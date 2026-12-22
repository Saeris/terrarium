import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createTerrarium } from "../terrarium";
import { PROCESS_HOOK_MS } from "./hooks";

/** A temporary directory of a test's own in the system's place, so it sees only what it made. Short, since Windows allows a path 260 characters and Miniflare's use most of them. */
const ownTemporary = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "tt-"));

  for (const name of ["TMPDIR", "TMP", "TEMP"]) {
    vi.stubEnv(name, dir);
  }

  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  return dir;
};

/** The pid of a process that has ended. */
const gonePid = async (): Promise<string> => {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });

  await once(child, "exit");

  return String(child.pid);
};

/** A sandbox in memory keeps its PDSes' databases and blobs in the system's temporary directory. A self-hosted runner that cancels jobs, or a watcher that's killed all day, fills its disk with them: this machine had 2,337 when this was written. */
describe("what a sandbox keeps in the system's temporary directory", () => {
  it(
    "is gone once the sandbox is disposed",
    async () => {
      const temporary = await ownTemporary();

      {
        await using terrarium = await createTerrarium();

        await terrarium.createAccount({ name: "alice" });
        await expect(readdir(temporary)).resolves.not.toEqual([]);
      }

      await expect(readdir(temporary)).resolves.toEqual([]);
    },
    PROCESS_HOOK_MS
  );

  it(
    "is removed by the next sandbox when its process was killed, and nothing else is",
    async () => {
      const temporary = await ownTemporary();
      const pid = String(process.pid);
      let made: string[];

      {
        await using terrarium = await createTerrarium();

        await terrarium.createAccount({ name: "alice" });
        made = await readdir(temporary);
      }

      // Its name says whose it is, which is all that's left to go by after a kill.
      expect(made).toHaveLength(1);
      expect(made[0]).toContain(`-${pid}-`);

      const [name = ""] = made;
      const left = name.replace(`-${pid}-`, `-${await gonePid()}-`);
      const others = [
        // A sandbox running now, in another process.
        name.replace(`-${pid}-`, `-${String(process.ppid)}-`),
        // Another machine's, or another container's, whose pids aren't this one's, in a directory they share.
        left.replace(/^terrarium-\w+-/u, "terrarium-0000-"),
        // Someone else's Miniflare, and an older Terrarium's: nothing says whether they're in use.
        "miniflare-68f66c2ea84905d183198b3c17a5f480",
        "terrarium-reference-ikgM2b",
        `${left}.bak`
      ];

      await Promise.all(
        [left, ...others].map(async (each) => {
          await mkdir(join(temporary, each, "do"), { recursive: true });
          await writeFile(join(temporary, each, "do", "one.sqlite"), "");
        })
      );

      {
        await using terrarium = await createTerrarium();

        await terrarium.createAccount({ name: "alice" });
        await vi.waitFor(async () => {
          await expect(readdir(temporary)).resolves.not.toContain(left);
        });
      }

      expect((await readdir(temporary)).toSorted()).toEqual(others.toSorted());
    },
    PROCESS_HOOK_MS * 2
  );
});
