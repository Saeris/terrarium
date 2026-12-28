import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir, uptime } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { setTimeout as sleep } from "node:timers/promises";
import { waitForLock } from "../lock";
import { startServer } from "../server";
import { createTerrarium } from "../terrarium";
import { sandboxPorts } from "./ports";

/** A state directory of a test's own, removed after it. */
const fresh = async (): Promise<{ dir: string; lock: string }> => {
  const dir = await mkdtemp(join(tmpdir(), "terrarium-lock-"));

  onTestFinished(async () =>
    rm(dir, { recursive: true, force: true, maxRetries: 5 })
  );

  return { dir, lock: join(dir, "sandbox.lock") };
};

/** A process that isn't a sandbox's, running until it's killed. */
const other = async (): Promise<{ pid: number; kill: () => Promise<void> }> => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore"
  });
  const kill = async (): Promise<void> => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await once(child, "exit");
    }
  };

  onTestFinished(kill);
  await once(child, "spawn");

  return { pid: child.pid ?? 0, kill };
};

/** Leave a lock as the sandbox in process `pid` would, started `ago` milliseconds ago. */
const leave = async (lock: string, pid: number, ago = 1000): Promise<void> =>
  writeFile(lock, JSON.stringify({ pid, started: Date.now() - ago }));

/** Two sandboxes on one directory each hold all of its state in memory and write it whole, so the last save wins and the other's accounts are gone, with nothing said: two test files given one `dir`, or `terrarium start` beside a dev server that has its own. */
describe("a state directory", () => {
  it("is one sandbox's at a time: a second is refused at once, told which process has it", async () => {
    const { dir } = await fresh();

    {
      await using first = await createTerrarium({ dir });

      await expect(createTerrarium({ dir })).rejects.toThrow(
        new RegExp(`${String(process.pid)}.*sandbox\\.lock`, "su")
      );
      // Refusing the second takes nothing from the first.
      expect(first.owns(`${first.plcUrl}/_health`)).toBe(true);
      await expect(createTerrarium({ dir })).rejects.toThrow(/sandbox\.lock/u);
    }

    await using again = await createTerrarium({ dir });

    expect(again.accounts()).toEqual([]);
  });

  // `kill -9`, a runner cancelling a job, or a laptop losing power leaves the lock behind: a sandbox that had to be told so by hand would be worse than one with no lock.
  it("is refused while the process that has it runs, and taken over once that's gone without letting go", async () => {
    const { dir, lock } = await fresh();
    const { pid, kill } = await other();

    await leave(lock, pid);
    await expect(createTerrarium({ dir })).rejects.toThrow(
      new RegExp(`process ${String(pid)}`, "u")
    );

    await kill();

    await using terrarium = await createTerrarium({ dir });

    expect(terrarium.accounts()).toEqual([]);
    await expect(readFile(lock, "utf8")).resolves.toContain(
      String(process.pid)
    );
  });

  // A cached directory restored on another runner, or a machine started again, has a lock whose pid is by now somebody else's.
  it("is taken over from a sandbox that ran before this machine started, whatever has its pid now", async () => {
    const { dir, lock } = await fresh();
    const { pid } = await other();

    await leave(lock, pid, (uptime() + 3600) * 1000);

    await using terrarium = await createTerrarium({ dir });

    expect(terrarium.accounts()).toEqual([]);
  });

  // A container gives the same pid to the same command every time it starts.
  it("is taken over from an earlier process that had this one's pid", async () => {
    const { dir, lock } = await fresh();

    await leave(lock, process.pid, (process.uptime() + 60) * 1000);

    await using terrarium = await createTerrarium({ dir });

    expect(terrarium.accounts()).toEqual([]);
  });

  it("is taken over when its lock was cut short as it was written", async () => {
    const { dir, lock } = await fresh();

    await writeFile(lock, "");

    await using terrarium = await createTerrarium({ dir });

    expect(terrarium.accounts()).toEqual([]);
  });

  // Two test files starting together after a killed run both find its lock.
  it("goes to one sandbox alone when several find it left behind at once", async () => {
    const { dir, lock } = await fresh();
    const { pid, kill } = await other();

    await kill();
    await leave(lock, pid);

    const started = await Promise.allSettled(
      Array.from({ length: 5 }, async () => createTerrarium({ dir }))
    );
    const won = started.flatMap((each) =>
      each.status === "fulfilled" ? [each.value] : []
    );

    await Promise.all(won.map(async (each) => each.dispose()));
    expect(won).toHaveLength(1);
  });

  // The Vite plugin's sandbox goes with the dev server and comes back with the next, in the same process.
  it("can be had again by the same process once its server is closed, or never came up", async () => {
    const { dir, lock } = await fresh();
    const given = await sandboxPorts();

    for (let time = 0; time < 2; time += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other is what's tested.
      const server = await startServer({ dir, ...given });

      expect(existsSync(lock)).toBe(true);
      // oxlint-disable-next-line eslint/no-await-in-loop -- likewise.
      await server.close();
      expect(existsSync(lock)).toBe(false);
    }

    const state = join(dir, "terrarium.json");

    await writeFile(state, "{");
    await expect(createTerrarium({ dir })).rejects.toThrow(/isn't whole/u);
    expect(existsSync(lock)).toBe(false);
  });
});

/** Builds of one `cf` project write to one directory, and test files that start it run in processes of their own: refused, all but one would fail, and let in, one would read what another had half written. */
describe("a lock that's waited for", () => {
  it("is had only once the process that has it lets go", async () => {
    const { lock } = await fresh();
    const { pid } = await other();

    await leave(lock, pid);

    const waiting = waitForLock(lock);

    // Long enough to have looked several times.
    await expect(
      Promise.race([waiting, sleep(1000, "still waiting")])
    ).resolves.toBe("still waiting");
    await rm(lock);

    {
      // oxlint-disable-next-line eslint/no-unused-vars -- held for its scope, which is what `using` is for.
      using _lock = await waiting;

      await expect(readFile(lock, "utf8")).resolves.toContain(
        String(process.pid)
      );
    }

    expect(existsSync(lock)).toBe(false);
  });

  // A test run stopped in the middle of a build mustn't hold up every run after it.
  it("is taken over from a process that's gone without letting go", async () => {
    const { lock } = await fresh();
    const { pid, kill } = await other();

    await leave(lock, pid);

    const waiting = waitForLock(lock);

    await kill();

    // oxlint-disable-next-line eslint/no-unused-vars -- held for its scope, which is what `using` is for.
    using _lock = await waiting;

    await expect(readFile(lock, "utf8")).resolves.toContain(
      String(process.pid)
    );
  });
});
