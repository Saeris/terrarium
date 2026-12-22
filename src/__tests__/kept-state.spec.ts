import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { createApps } from "../apps";
import { createPlc } from "../plc";
import { createTerrarium, type Account, type Terrarium } from "../terrarium";
import { PROCESS_HOOK_MS } from "./hooks";

/**
 * A sandbox's directory is all there is of its accounts: their DIDs, their keys, and what's been written to their repos. Whatever goes wrong with it, a sandbox started there again has to have the same accounts or say why it can't, and never start without them and write over what's left.
 */

const { killed } = vi.hoisted(() => ({
  /** Where to copy the state directory to once an account's PDS has started, which is before the state file names the account: what a kill at that moment leaves. */
  killed: { dir: "", copy: "" }
}));

vi.mock(import("../engines/cirrus"), async (original) => {
  const real = await original();

  return {
    ...real,
    startCirrus: async (options) => {
      const cirrus = await real.startCirrus(options);

      return {
        ...cirrus,
        async upgrade(url, hear) {
          const socket = await cirrus.upgrade(url, hear);

          if (killed.copy !== "") {
            await cp(killed.dir, killed.copy, {
              recursive: true,
              // It names this process, which a sandbox killed wouldn't still be.
              filter: (path) => !path.endsWith("sandbox.lock")
            });
            killed.copy = "";
          }

          return socket;
        }
      };
    }
  };
});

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

/** What an account's repo holds, as its PDS lists it. */
const urisOf = async (
  terrarium: Terrarium,
  { endpoint, did }: Account
): Promise<string> =>
  (
    await terrarium.fetch(
      `${endpoint}/xrpc/com.atproto.repo.listRecords?repo=${did}&collection=com.example.note`
    )
  ).text();

const NOTE = {
  collection: "com.example.note",
  rkey: "one",
  record: { text: "hi" }
};

/** An account is in three places: the PLC directory, its PDS's storage and the state file. A CI job cancelled while its setup makes accounts, or Ctrl+C in a first `terrarium start`, can stop between them, and the directory is then cached or started again from. */
describe("a sandbox killed while it was making an account", () => {
  // Made over what's there, it would answer as one DID with another's records in its repo, and nothing would say why.
  it(
    "won't make it over the data the first left, and says what to delete to have it afresh",
    async () => {
      const dir = await fresh();
      const copy = await fresh();

      killed.dir = dir;
      killed.copy = copy;

      {
        await using terrarium = await createTerrarium({ dir });

        await terrarium.createAccount({ name: "bob" });
      }

      await using terrarium = await createTerrarium({ dir: copy });
      const left = join(copy, "pds", "bob");

      // The kill left his data, and no account.
      expect(terrarium.accounts()).toEqual([]);
      expect(existsSync(left)).toBe(true);

      const refused = await terrarium
        .createAccount({ name: "bob" })
        .then(() => "", String);

      expect(refused).toContain(`${left} has data of an account called bob`);
      expect(refused).toContain("delete that directory");
      expect(existsSync(left)).toBe(true);

      await rm(left, { recursive: true });

      const bob = await terrarium.createAccount({ name: "bob" });

      await terrarium.seed("bob", [NOTE]);
      await expect(urisOf(terrarium, bob)).resolves.toContain(
        `at://${bob.did}/com.example.note/one`
      );
    },
    PROCESS_HOOK_MS * 2
  );

  // "Handle already taken" by itself sends someone looking for another account of that name, and there's none to be found.
  it("says why a reference PDS has the handle already, and what to do about it", async () => {
    const dir = await fresh();
    const rae = { name: "rae", engine: "reference" } as const;

    {
      await using terrarium = await createTerrarium({ dir });

      await terrarium.createAccount(rae);
    }

    // As the state file was between that PDS making the account and it being kept.
    const file = join(dir, "terrarium.json");
    const state = JSON.parse(await readFile(file, "utf8")) as object;

    await writeFile(file, JSON.stringify({ ...state, accounts: [] }));

    await using terrarium = await createTerrarium({ dir });
    const refused = await terrarium.createAccount(rae).then(() => "", String);

    expect(refused).toContain(
      "already has an account at rae.reference.test that isn't in"
    );
    expect(refused).toContain(`delete ${dir} to start the whole sandbox`);
  }, 200_000);
});

describe("an account that couldn't be made", () => {
  // A start that fails, on a busy runner say, is tried again: the second has to be as good as a first.
  it(
    "can be asked for again",
    async () => {
      const dir = await fresh();

      await using terrarium = await createTerrarium({ dir });

      killed.dir = join(dir, "nothing-here");
      killed.copy = join(dir, "copy");
      await expect(terrarium.createAccount({ name: "bob" })).rejects.toThrow(
        /ENOENT/u
      );
      killed.copy = "";

      const bob = await terrarium.createAccount({ name: "bob" });

      await terrarium.seed("bob", [NOTE]);
      await expect(urisOf(terrarium, bob)).resolves.toContain(bob.did);
    },
    PROCESS_HOOK_MS * 2
  );
});
