import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { startCfApp, type CfApp } from "../cf";
import { temporaryDirectory } from "../temporary";
import { createTerrarium, type Account, type Terrarium } from "../terrarium";
import { cfProject } from "./cf-project";
import { PROCESS_HOOK_MS } from "./hooks";

/**
 * A Workers app configured with Cloudflare's `cf` should get into the sandbox from its project alone, built as `cf deploy` builds it, so a project tests what it ships rather than a hand-assembled copy of it.
 */

/** Longer than a hook's: each app started is a build, and those of one project take turns. */
const BUILDS_MS = 120_000;

describe("a cf app in the sandbox", () => {
  let project: Awaited<ReturnType<typeof cfProject>>;
  let terrarium: Terrarium;
  let alice: Account;
  let app: CfApp;

  const get = async (url: string): Promise<unknown> =>
    (await terrarium.fetch(new Request(url))).json();

  beforeAll(async () => {
    project = await cfProject();
    terrarium = await createTerrarium();
    alice = await terrarium.createAccount({ name: "alice" });
    app = await startCfApp(terrarium, {
      project: project.path,
      host: "app.example.internal",
      vars: { ORIGIN: "https://app.example.internal", OPERATOR: "alice" }
    });
  }, BUILDS_MS);

  afterAll(async () => {
    await app.dispose();
    await terrarium.dispose();
    await project[Symbol.asyncDispose]();
  }, PROCESS_HOOK_MS);

  it("is configured and built as it deploys, with its local secrets, and the sandbox's own overrides on top", async () => {
    await expect(get(`${app.url}/env`)).resolves.toEqual({
      greeting: "from cloudflare.config.ts",
      secret: "from .dev.vars",
      origin: "https://app.example.internal",
      // Not in the project's config, as a deployment's own settings needn't be.
      operator: "alice",
      // Not `test`, which Vitest sets here: a library that checks it would run its development build, which isn't what ships.
      builtFor: "production"
    });
  });

  it("runs the modules cf writes beside the bundle, each as the kind it is, as Cloudflare runs them", async () => {
    // An app that uses WebAssembly (an image or PDF library), or imports text or data, can't be tested as it ships otherwise.
    await expect(get(`${app.url}/modules`)).resolves.toEqual({
      wasm: 42,
      text: "from greeting.txt",
      data: [1, 2, 3]
    });
  });

  it("reaches the sandbox through its own network, at the addresses it already uses", async () => {
    await expect(get(`${app.url}/?did=${alice.did}`)).resolves.toEqual({
      pds: "https://alice.terrarium.test"
    });
  });

  it("keeps what its Durable Objects store from one request to the next", async () => {
    // Where an app on Workers keeps its state: sessions, a group host's groups.
    await expect(get(`${app.url}/count`)).resolves.toEqual({ count: 1 });
    await expect(get(`${app.url}/count`)).resolves.toEqual({ count: 2 });
  });

  it(
    "builds in the mode it's given, with that mode's secrets",
    async () => {
      // A project's staging or test settings are only in the config that mode returns, and in no other build.
      await writeFile(
        join(project.path, ".dev.vars.staging"),
        `SECRET="from .dev.vars.staging"\n`
      );
      await using staging = await startCfApp(terrarium, {
        project: project.path,
        host: "staging.example.internal",
        mode: "staging"
      });

      await expect(get(`${staging.url}/env`)).resolves.toMatchObject({
        greeting: "from cloudflare.config.ts, for staging",
        secret: "from .dev.vars.staging"
      });
    },
    BUILDS_MS
  );

  it(
    "runs each of several started at once from one project as it was asked for",
    async () => {
      // They're all built in the one directory: without turns, one would read, or delete, another's build.
      const modes = ["production", "staging", "production", "staging"];
      await using apps = new AsyncDisposableStack();
      const started = await Promise.all(
        modes.map(async (mode, index) =>
          apps.use(
            await startCfApp(terrarium, {
              project: project.path,
              host: `app-${String(index)}.example.internal`,
              mode
            })
          )
        )
      );
      const greetings = await Promise.all(
        started.map(async ({ url }) => get(`${url}/env`))
      );

      expect(greetings).toMatchObject(
        modes.map((mode) => ({
          greeting:
            mode === "staging"
              ? "from cloudflare.config.ts, for staging"
              : "from cloudflare.config.ts"
        }))
      );
    },
    BUILDS_MS
  );

  it(
    "waits to build while another process builds the project",
    async () => {
      // Vitest runs each test file in a process of its own: two that start one project would otherwise read each other's half-written builds, on a busy machine and hardly ever on a quiet one.
      await using shared = await cfProject();
      const output = join(shared.path, ".cloudflare");
      const lock = join(output, "terrarium.lock");
      const builder = spawn(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        { stdio: "ignore" }
      );

      try {
        await once(builder, "spawn");
        await mkdir(output);
        await writeFile(
          lock,
          JSON.stringify({ pid: builder.pid, started: Date.now() })
        );

        const starting = startCfApp(terrarium, {
          project: shared.path,
          host: "waits.example.internal"
        });

        // Longer than a build takes.
        await expect(
          Promise.race([starting, sleep(5000, "still waiting")])
        ).resolves.toBe("still waiting");
        expect(existsSync(join(output, "output"))).toBe(false);
        await rm(lock);

        await using started = await starting;

        await expect(get(`${started.url}/env`)).resolves.toMatchObject({
          greeting: "from cloudflare.config.ts"
        });
        // Let go of once it's built, not once the app is disposed: the next file's turn doesn't wait for this one's tests.
        expect(existsSync(lock)).toBe(false);
      } finally {
        builder.kill("SIGKILL");
      }
    },
    BUILDS_MS
  );

  it("serves its static assets, whatever becomes of the build it was started from", async () => {
    // The next app started from the project deletes that build, with the first still running.
    await rm(join(project.path, ".cloudflare"), { recursive: true });

    const response = await terrarium.fetch(new Request(`${app.url}/page.txt`));

    await expect(response.text()).resolves.toBe("from public");
  });

  it(
    "is gone from the sandbox once it's disposed",
    async () => {
      // A host left behind would answer the next test's requests from a stopped Worker.
      const gone = await startCfApp(terrarium, {
        project: project.path,
        host: "gone.example.internal"
      });

      expect(terrarium.hosts()).toContain("gone.example.internal");

      await gone.dispose();

      expect(terrarium.hosts()).not.toContain("gone.example.internal");
      await expect(
        gone.miniflare.dispatchFetch(`${gone.url}/env`)
      ).rejects.toThrow("disposed");
    },
    BUILDS_MS
  );

  it(
    "reads its secrets from .env when it has no .dev.vars, as cf dev does",
    async () => {
      await using other = await cfProject();

      await rm(join(other.path, ".dev.vars"));
      await writeFile(join(other.path, ".env"), "SECRET=from .env\n");
      await writeFile(join(other.path, ".env.local"), "SECRET=from .env.local");
      await using started = await startCfApp(terrarium, {
        project: other.path,
        host: "env.example.internal"
      });

      await expect(get(`${started.url}/env`)).resolves.toMatchObject({
        secret: "from .env.local"
      });
    },
    BUILDS_MS
  );

  it("refuses a directory that isn't a cf project, and leaves it as it was", async () => {
    // `cf build` would set it up for Cloudflare instead: install packages and write a config nobody asked for.
    await using empty = await temporaryDirectory();

    await writeFile(join(empty.path, "package.json"), "{}");
    await expect(
      startCfApp(terrarium, {
        project: empty.path,
        host: "empty.example.internal"
      })
    ).rejects.toThrow("no cloudflare.config.ts");
    await expect(readdir(empty.path)).resolves.toEqual(["package.json"]);
  });
});
