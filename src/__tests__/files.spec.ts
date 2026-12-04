import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { replaceFile } from "../files";

/**
 * The sandbox keeps its state in files it replaces whole on every change, and changes come at once: a suite's setup makes its accounts together. Saves of one file asked for together must neither fail each other nor leave the file without a change one of them was asked to keep.
 */

describe("replacing a file", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "terrarium-files-"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  // Saves are asked for a few at a time over a few milliseconds, as accounts made at once finish, so some come while another's write is under way: without saves of one file taking turns, their writes and renames would overlap on every run, on any platform.
  it("saves every change asked for at once, and the file ends with all of them", async () => {
    const file = join(dir, "state.json");
    const state: number[] = [];

    for (let round = 0; round < 10; round++) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each round is a burst of its own, after the last one has settled.
      await Promise.all(
        Array.from({ length: 20 }, async (_, at) => {
          await sleep(at % 5);
          state.push(round * 20 + at);

          return replaceFile(file, () => JSON.stringify(state));
        })
      );
    }

    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(state);
    expect(state).toHaveLength(200);
  });
});
