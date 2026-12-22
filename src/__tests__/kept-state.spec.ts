import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createApps } from "../apps";
import { createPlc } from "../plc";
import { createTerrarium } from "../terrarium";
import { PROCESS_HOOK_MS } from "./hooks";

/**
 * A sandbox's directory is all there is of its accounts: their DIDs, their keys, and what's been written to their repos. Whatever goes wrong with it, a sandbox started there again has to have the same accounts or say why it can't, and never start without them and write over what's left.
 */

/** A state directory of a test's own, removed when the test is over. */
const fresh = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "terrarium-kept-"));

  onTestFinished(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }, PROCESS_HOOK_MS);

  return dir;
};

/** Everything a sandbox reads back when it starts, and what reads it. */
const KEPT = [
  {
    name: "terrarium.json",
    start: async (dir: string): Promise<unknown> => {
      await using terrarium = await createTerrarium({ dir });

      return terrarium.accounts();
    }
  },
  {
    name: "plc.json",
    start: async (dir: string): Promise<unknown> =>
      createPlc({ file: join(dir, "plc.json") })
  },
  {
    name: "apps.json",
    start: async (dir: string): Promise<unknown> => {
      await using terrarium = await createTerrarium();

      return await createApps(terrarium, { file: join(dir, "apps.json") });
    }
  }
];

describe.each(KEPT)("$name, when it can't be used", ({ name, start }) => {
  // On Windows a virus scanner or a backup holds a file for a moment, and one written as root can't be read by anyone else: neither means there's no state. Taken for none, the sandbox starts empty and its next save replaces every account. A directory in the file's place is a file that's there and can't be read, on any platform.
  it("stops the sandbox from starting when it's there and can't be read, saying which file and why", async () => {
    const dir = await fresh();

    await mkdir(join(dir, name));

    await expect(start(dir)).rejects.toThrow(
      new RegExp(`${name.replace(".", "\\.")}.*EISDIR`, "su")
    );
  });

  // Cut short by a full disk, or a copy that didn't finish: there may still be keys in it to get back, so it's left as it is.
  it.each([
    { what: "cut short", contents: '{"version":2,"accounts":[{"na' },
    { what: "empty", contents: "" },
    { what: "something else", contents: '{"version":2,"accounts":7}' }
  ])(
    "stops the sandbox from starting when it's $what, and leaves it as it was",
    async ({ contents }) => {
      const dir = await fresh();
      const file = join(dir, name);

      await writeFile(file, contents);

      await expect(start(dir)).rejects.toThrow(name);
      await expect(readFile(file, "utf8")).resolves.toBe(contents);
    }
  );

  it("starts afresh when it isn't there", async () => {
    await expect(start(await fresh())).resolves.toBeDefined();
  });
});

describe("a state file from an earlier Terrarium", () => {
  // The one mismatch there's something particular to do about, which any other mustn't be blamed on.
  it("is said to be one, and a damaged one isn't", async () => {
    const dir = await fresh();
    const file = join(dir, "terrarium.json");

    await writeFile(file, '{"version":1,"accounts":[]}');
    await expect(createTerrarium({ dir })).rejects.toThrow(/older Terrarium/u);
    await writeFile(file, '{"version":2,"accounts":7}');
    await expect(createTerrarium({ dir })).rejects.not.toThrow(
      /older Terrarium/u
    );
  });
});
