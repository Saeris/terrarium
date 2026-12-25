import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vite-plus/test";
import { createTerrarium } from "../terrarium";
import { PROCESS_HOOK_MS } from "./hooks";

/**
 * A Cirrus account's `workerd` can die: out of memory on a small CI runner, say. Miniflare starts it again by itself, so the account goes on answering, and everything it writes has to go on reaching Jetstream.
 */

const run = promisify(execFile);

/** Every `workerd` this process started. */
const workerds = async (): Promise<number[]> => {
  const { stdout } =
    process.platform === "win32"
      ? await run("powershell.exe", [
          "-NoProfile",
          "-Command",
          `Get-CimInstance Win32_Process -Filter "ParentProcessId=${String(process.pid)} AND Name='workerd.exe'" | Select-Object -ExpandProperty ProcessId`
        ])
      : await run("pgrep", ["-P", String(process.pid), "workerd"]);

  return stdout.split(/\s+/u).filter(Boolean).map(Number);
};

describe("an account whose workerd dies", () => {
  // Tests that wait on Jetstream for the account would otherwise each time out, while its PDS looks healthy.
  it(
    "is on Jetstream again once it's back, with what it wrote meanwhile, each once",
    async () => {
      await using terrarium = await createTerrarium();

      await terrarium.createAccount({ name: "alice" });

      const heard: string[] = [];

      terrarium.jetstream.subscribe(
        { wantedDids: [], wantedCollections: ["com.example.note"] },
        (event) => {
          heard.push(event.kind === "commit" ? event.commit.rkey : "");
        }
      );

      const write = async (rkey: string): Promise<void> => {
        await terrarium.seed("alice", [
          { collection: "com.example.note", rkey, record: { rkey } }
        ]);
      };

      await write("before");
      await vi.waitFor(() => {
        expect(heard).toEqual(["before"]);
      });

      const [pid = 0, ...others] = await workerds();

      expect(others).toEqual([]);
      process.kill(pid, "SIGKILL");
      // Refused until Miniflare has it running again, which may be before Jetstream follows it again.
      await vi.waitFor(async () => write("after"), {
        timeout: 30_000,
        interval: 50
      });
      await write("later");
      await vi.waitFor(
        () => {
          expect(heard).toContain("later");
        },
        { timeout: 30_000 }
      );

      expect(heard).toEqual(["before", "after", "later"]);
      await expect(
        terrarium.events.list({ component: "pds:alice", kinds: ["lifecycle"] })
      ).resolves.toContainEqual(
        expect.objectContaining({
          data: expect.objectContaining({
            message: expect.stringMatching(/firehose dropped/u)
          })
        })
      );
    },
    PROCESS_HOOK_MS * 2
  );
});
