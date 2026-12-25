import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestProject } from "vitest/node";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { isRunning, startServer } from "../server";
import { serve } from "../serve";
import { globalSetup } from "../vitest-setup";
import { freePorts } from "./ports";
import { PROCESS_HOOK_MS } from "./hooks";

/**
 * A project's tests against its own dev server shouldn't each need a page of code that spawns it, polls for it, and kills what it started. One line does it, so that line has to leave nothing behind: a dev server or a sandbox that outlives its run holds the ports the next one needs, and hands it stale state. It has to leave alone what it didn't start, and say why when the dev server never comes up. Only a real Vitest run calls a global setup as a project's does, so the fixture project's runs in one of its own.
 */

const FIXTURE = fileURLToPath(
  new URL("./fixtures/dev-server/", import.meta.url)
);
const VITEST = fileURLToPath(
  new URL("../../node_modules/vitest/vitest.mjs", import.meta.url)
);
const CHILD = fileURLToPath(
  new URL("../../dist/dev-server-child.mjs", import.meta.url)
);

/** A run starts a Vitest, a dev server, a sandbox and an account's PDS, one after another. */
const RUN_MS = 2 * PROCESS_HOOK_MS;

describe("a Vitest global setup that starts the project's dev server", () => {
  let port: number;
  let control: string;
  let app: string;
  let state: string;
  let ready: string;

  /** The fixture project's tests, as a developer runs them, or with `CI`, as its CI job does. */
  const start = (env: Readonly<Record<string, string>> = {}): ChildProcess =>
    spawn(process.execPath, [VITEST, "run", "--config", "vitest.config.ts"], {
      cwd: FIXTURE,
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            ([name]) =>
              !name.startsWith("VITEST") &&
              name !== "CI" &&
              name !== "TERRARIUM_URL"
          )
        ),
        NO_COLOR: "1",
        FIXTURE_PORT: String(port),
        ...env
      },
      timeout: RUN_MS
    });

  /** Whether they passed, and what they printed. */
  const run = async (
    env?: Readonly<Record<string, string>>
  ): Promise<{ passed: boolean; printed: string }> => {
    const tests = start(env);
    let printed = "";
    const print = (chunk: Buffer): void => {
      printed += chunk.toString();
    };

    tests.stdout?.on("data", print);
    tests.stderr?.on("data", print);

    const [code]: unknown[] = await once(tests, "close");

    return { passed: code === 0, printed };
  };

  beforeEach(async () => {
    if (!existsSync(CHILD)) {
      throw new Error(
        `${CHILD} is missing: build with \`vp pack\` before testing the global setup.`
      );
    }

    port = await freePorts();
    control = `http://127.0.0.1:${String(port)}`;
    app = `http://127.0.0.1:${String(port + 40)}`;
    state = join(FIXTURE, "node_modules", `.terrarium-${String(port)}`);
    ready = join(FIXTURE, "node_modules", `.ready-${String(port)}`);
    // What an earlier run left, which `fresh` is there to clear.
    await mkdir(state, { recursive: true });
    await writeFile(join(state, "stale"), "");
  });

  afterEach(async () => {
    await Promise.all(
      [
        state,
        ready,
        join(FIXTURE, "node_modules", `.vite-${String(port)}`)
      ].map(async (path) =>
        rm(path, { recursive: true, force: true, maxRetries: 10 })
      )
    );
  }, PROCESS_HOOK_MS);

  it(
    "starts it in a fresh sandbox, tells the tests where both are, and stops both",
    async () => {
      const log = join(state, "..", `.cloudflared-${String(port)}`);
      const { passed, printed } = await run({ FAKE_CLOUDFLARED_LOG: log });

      expect(printed).toMatch(/Tests {2}3 passed \(3\)/u);
      expect(passed).toBe(true);
      // Its config shares the dev server, which a run's never is: there's nobody to let anyone in.
      expect(existsSync(log)).toBe(false);
      await rm(log, { force: true });
      // `ready` ran with the app answering, before the tests did.
      await expect(readFile(ready, "utf8")).resolves.toBe("200");
      expect(existsSync(join(state, "stale"))).toBe(false);
      await expect(isRunning(control)).resolves.toBe(false);
      await expect(fetch(app)).rejects.toThrow("fetch failed");
    },
    RUN_MS
  );

  // It deletes what it's told to before every run, so a slip in a path mustn't reach a home directory, or the project itself.
  it.each(["..", ".", "../other", FIXTURE, "node_modules/../.."])(
    "won't delete %s, which isn't inside the project",
    async (dir) => {
      const project = { config: { root: FIXTURE } } as TestProject;

      await expect(globalSetup({ fresh: [dir] })(project)).rejects.toThrow(
        "so it won't be deleted"
      );
    }
  );

  // Starting another would put it in the first one's place in the sandbox, and take that place away when the run ends, under whoever is watching the tests in it.
  it(
    "uses a dev server already in the sandbox as it is, and leaves it running",
    async () => {
      await using server = await startServer({
        port,
        ports: {
          plc: port + 2,
          jetstream: port + 4,
          proxy: port + 6,
          pds: port + 20
        }
      });

      await server.terrarium.createAccount({ name: "alice" });

      await using byHand = await serve(
        async () =>
          Response.json({
            text: "from the config",
            vitest: null,
            said: "for the dev server"
          }),
        { host: "127.0.0.1", port: port + 40 }
      );

      await server.apps.add({ host: "notes.internal", url: byHand.url });

      const { passed, printed } = await run();

      expect(printed).toMatch(/Tests {2}3 passed \(3\)/u);
      expect(passed).toBe(true);
      expect(server.apps.list()).toEqual([
        { host: "notes.internal", url: byHand.url }
      ]);
      // Nothing of a running sandbox's is deleted, and what `ready` does is done already.
      expect(existsSync(join(state, "stale"))).toBe(true);
      expect(existsSync(ready)).toBe(false);
    },
    RUN_MS
  );

  it(
    "fails the run when `ready` does, saying why, and stops both",
    async () => {
      const { passed, printed } = await run({ FIXTURE_FAILS: "ready" });

      expect(passed).toBe(false);
      expect(printed).toContain("the app never caught up");
      await expect(isRunning(control)).resolves.toBe(false);
      await expect(fetch(app)).rejects.toThrow("fetch failed");
    },
    RUN_MS
  );

  // A run stopped from outside, as a CI job that's cancelled or a coding agent's that ran too long is, never calls its teardown.
  it(
    "stops both when the run is killed",
    async () => {
      const tests = start();

      // Once both are up, and have nothing more to print: a line nobody's there to read would end the process on its own.
      await expect
        .poll(() => existsSync(ready), { timeout: PROCESS_HOOK_MS })
        .toBe(true);
      tests.kill("SIGKILL");
      await expect
        .poll(async () => isRunning(control), { timeout: PROCESS_HOOK_MS })
        .toBe(false);
      await expect(fetch(app)).rejects.toThrow("fetch failed");
    },
    RUN_MS
  );

  // The dev server's own words, which are all there is to go on: here, a port something else holds.
  it(
    "fails the run with what the dev server printed when it can't start",
    async () => {
      // oxlint-disable-next-line eslint/no-unused-vars -- held for its scope, which is what `using` is for.
      await using _held = await serve(async () => new Response(), {
        host: "127.0.0.1",
        port: port + 40
      });
      const { passed, printed } = await run({
        GITHUB_ACTIONS: "true",
        FIXTURE_PRINTS: "\n::error::forged\n"
      });

      expect(passed).toBe(false);
      // What it printed goes in the job's log, which GitHub's runner reads for commands.
      expect(printed).toContain(String.raw`\u003a:error::forged`);
      expect(printed).not.toMatch(/^\s*::error::forged/mu);
      expect(printed).toContain(`Port ${String(port + 40)} is already in use`);
      await expect(isRunning(control)).resolves.toBe(false);
    },
    RUN_MS
  );

  // On a machine CI jobs share, the sandbox at the config's port may be another job's, or one a pull request put there, and this one's tests would hand it their accounts.
  it(
    "starts a sandbox of its own in CI, whatever is at the config's port",
    async () => {
      await using other = await startServer({
        port,
        ports: {
          plc: port + 2,
          jetstream: port + 4,
          proxy: port + 6,
          pds: port + 20
        }
      });
      const { passed, printed } = await run({ CI: "true" });

      expect(printed).toMatch(/Tests {2}3 passed \(3\)/u);
      expect(passed).toBe(true);
      expect(other.terrarium.accounts()).toEqual([]);
      // Its own, so it began from nothing.
      expect(existsSync(join(state, "stale"))).toBe(false);
    },
    RUN_MS
  );

  // The tests would be told the sandbox is where nothing is, and each fail for it.
  it(
    "fails the run when there's no sandbox at TERRARIUM_URL, naming it",
    async () => {
      const nowhere = `http://127.0.0.1:${String(port + 30)}`;
      const { passed, printed } = await run({ TERRARIUM_URL: nowhere });

      expect(passed).toBe(false);
      expect(printed).toContain(
        `TERRARIUM_URL is ${nowhere}, but no Terrarium sandbox answers there`
      );
      await expect(isRunning(control)).resolves.toBe(false);
    },
    RUN_MS
  );

  // It was taken for the dev server's, which threw in Vitest's own process and lost the real one, for a wait of five minutes.
  it(
    "isn't misled by what a plugin of the project's says to it first",
    async () => {
      const { passed, printed } = await run({ FIXTURE_SPEAKS: "1" });

      expect(printed).toMatch(/Tests {2}3 passed \(3\)/u);
      expect(passed).toBe(true);
    },
    RUN_MS
  );

  // The tests only see ECONNREFUSED: what the dev server said as it went is all that says why.
  it(
    "says what the dev server printed when it ends while the tests run",
    async () => {
      const { passed, printed } = await run({ FIXTURE_FAILS: "running" });

      expect(passed).toBe(false);
      expect(printed).toContain(
        "the dev server ended with 1 while the tests were using it"
      );
      // And as the run's own failure, for one whose tests happened to pass.
      expect(printed).toContain("Terrarium's globalSetup: the dev server");
      expect(printed).toContain("the app fell over");
    },
    RUN_MS
  );
});
