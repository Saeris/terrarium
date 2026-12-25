import { chmod, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { startServer } from "../server";
import { PROCESS_HOOK_MS } from "./hooks";
import { sandboxPorts } from "./ports";

/**
 * A sandbox's state directory holds its accounts' keys and passwords, the reference PDS's and group hosts' secrets, and the private key of the certificate authority browsers on its proxy trust. On a machine several people use, such as a shared CI runner, none of that is another user's to read: neither in a directory Terrarium makes, nor in one an older version left open to everyone.
 */

const WINDOWS = "Windows has no file modes: who can read a file is its ACL's";

/** What Terrarium keeps in the directory itself, each with whatever secret it has. */
const FILES = [
  "apps.json",
  "events.jsonl",
  "jetstream.jsonl",
  "plc.json",
  "proxy.json",
  "terrarium.json",
  join("groups", "secrets.json")
];

/** Which of `paths` anyone but this user can read, write or enter. */
const open = async (paths: readonly string[]): Promise<string[]> => {
  const modes = await Promise.all(
    paths.map(async (path) => ({ path, mode: (await stat(path)).mode }))
  );

  return modes.flatMap(({ path, mode }) =>
    (mode & 0o077) === 0 ? [] : [`${path} ${(mode & 0o777).toString(8)}`]
  );
};

describe("a sandbox's state directory", () => {
  let parent: string;
  let dir: string;
  /** What others could read after its first run, and after a run on one left open to everyone. */
  const found: { made: string[]; reopened: string[] } = {
    made: [],
    reopened: []
  };

  beforeAll(async () => {
    parent = await mkdtemp(join(tmpdir(), "terrarium-private-"));
    // Terrarium's to make: `mkdtemp`'s own is private already.
    dir = join(parent, "state");

    const options = {
      ...(await sandboxPorts()),
      dir,
      groupHost: {
        worker: {
          script: fileURLToPath(
            new URL("./fixtures/group-host/index.js", import.meta.url)
          ),
          compatibilityDate: "2026-09-01",
          secrets: ["KEY"]
        }
      }
    };
    const paths = [dir, ...FILES.map((name) => join(dir, name))];

    {
      await using server = await startServer(options);

      await server.terrarium.createAccount({ name: "alice" });
      await fetch(`${server.url}/apps`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          host: "app.internal",
          url: "http://127.0.0.1:1"
        })
      });
    }

    found.made = await open(paths);

    // As an older version leaves them. On Windows this changes nothing.
    await Promise.all(
      paths.map(async (path) => chmod(path, path === dir ? 0o755 : 0o644))
    );

    {
      // oxlint-disable-next-line eslint/no-unused-vars -- held for its scope, which is what `using` is for.
      await using _again = await startServer(options);

      found.reopened = await open(paths);
    }
  }, 120_000);

  afterAll(async () => {
    await rm(parent, { recursive: true, force: true, maxRetries: 5 });
  }, PROCESS_HOOK_MS);

  // A file added to the state directory has to be thought about here too.
  it("has every file Terrarium keeps in it in this test", async () => {
    const files = (await readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map(({ name }) => name);

    expect(files.toSorted()).toEqual(
      FILES.filter((name) => !name.startsWith("groups"))
    );
  });

  it("is made readable by this user alone, and so is each file in it", ({
    skip
  }) => {
    skip(process.platform === "win32", WINDOWS);
    expect(found.made).toEqual([]);
  });

  it("is closed to everyone else when it's opened again after being left open", ({
    skip
  }) => {
    skip(process.platform === "win32", WINDOWS);
    expect(found.reopened).toEqual([]);
  });
});
