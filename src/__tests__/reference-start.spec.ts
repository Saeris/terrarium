import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { startReference } from "../engines/reference";
import type { Reporter } from "../events";
import { createTerrarium } from "../terrarium";

/**
 * The reference PDS runs in a process of its own, which the sandbox starts and waits on until it says it's ready. Whatever that process does on the way, the process holding the sandbox has to carry on: a line it prints mustn't crash it, a start that never finishes mustn't hang it, and one that fails mustn't leave its data behind. A stand-in child says what each case needs, in place of `@atproto/pds`.
 */

const { child } = vi.hoisted(() => ({
  /** What the stand-in child is asked to do. */
  child: { mode: "" }
}));

vi.mock(import("node:child_process"), async (original) => {
  const real = await original();
  const stand = fileURLToPath(
    new URL("./fixtures/reference/child.js", import.meta.url)
  );

  return {
    ...real,
    spawn: ((_command: string, _args: string[], options: { env: object }) =>
      real.spawn(process.execPath, [stand], {
        ...options,
        env: { ...options.env, TERRARIUM_FAKE_CHILD: child.mode }
      })) as typeof real.spawn
  };
});

const SECRETS = {
  jwtSecret: "jwt",
  adminPassword: "admin",
  rotationKey: "00"
};

/** Start the stand-in, reporting what it says to `said`. */
const start = async (
  mode: string,
  said: Parameters<Reporter>[0][] = [],
  readyMs?: number
): ReturnType<typeof startReference> => {
  child.mode = mode;

  return startReference({
    secrets: SECRETS,
    host: "127.0.0.1",
    port: 1,
    control: "http://127.0.0.1:1",
    report: (event) => {
      said.push(event);
    },
    ...(readyMs !== undefined && { readyMs })
  });
};

describe("the reference PDS's process, starting", () => {
  // Anything in its process may print to stdout, a `console.log({ a: 1 })` among it, which looks like JSON and isn't: it's what the process printed, and taking it for the ready line threw in the sandbox's own process, where nothing could catch it.
  it("takes a line that only looks like JSON for what it printed", async () => {
    const said: Parameters<Reporter>[0][] = [];
    const engine = await start("stray", said);

    await engine.dispose();

    expect(said).toContainEqual({
      kind: "output",
      data: { stream: "stdout", line: "{ a: 1 }" }
    });
  });

  // Its process loads some 3,800 modules, from packages any of which could read what it's handed: a CI job's tokens, which a pull request from anyone can reach by changing one of them.
  it("is handed nothing of this process's environment but what it needs to run", async () => {
    vi.stubEnv("NPM_TOKEN", "a job's secret");
    vi.stubEnv("PDS_EMAIL_SMTP_URL", "smtps://somebody:secret@mail.example");
    // GitHub's runner stops what a job leaves running by finding this in it.
    vi.stubEnv("RUNNER_TRACKING_ID", "github_1");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });

    const said: Parameters<Reporter>[0][] = [];
    const engine = await start("environment", said);

    await engine.dispose();

    const names = said
      .flatMap((event) => (event.kind === "output" ? [event.data.line] : []))
      .join(" ")
      .split(" ");

    expect(names).toEqual(
      expect.arrayContaining(["PDS_PORT", "RUNNER_TRACKING_ID"])
    );
    expect(names).not.toContain("NPM_TOKEN");
    expect(names).not.toContain("PDS_EMAIL_SMTP_URL");
  });

  // A temporary directory is made for its data each time, so one left by every failed start adds up, and nothing else will ever remove it.
  it("removes its temporary directory when it stops before it's ready", async () => {
    const failed = await start("exits").then(
      () => undefined,
      (error: unknown) => error
    );

    expect(failed).toBeInstanceOf(Error);

    const { message } = failed as Error;
    const data = /gave up in (?<dir>\S+)/u.exec(message)?.groups?.["dir"];

    expect(message).toMatch(/stopped before it was ready \(exit 3\)/u);
    expect(data).toBeDefined();
    expect(existsSync(data ?? "")).toBe(false);
  });

  // A start that hangs, loading or waiting on something that never comes, would hold the sandbox's start, and the test waiting on it, forever: it has to give up, say what the process said meanwhile, and stop it.
  it("gives up on a process that never says it's ready, saying what it printed, and stops it", async () => {
    const failed = await start("slow", [], 5000).then(
      () => undefined,
      (error: unknown) => error
    );

    expect(failed).toBeInstanceOf(Error);

    const { message } = failed as Error;
    const pid = Number(
      /as process (?<pid>\d+)/u.exec(message)?.groups?.["pid"]
    );

    expect(message).toMatch(/wasn't ready after 5 seconds/u);
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).toThrow();
  }, 20_000);

  // A test that fails or is cancelled while the reference PDS loads, which has taken over a minute, goes on to its `afterAll`: waiting there for the start to finish runs past the hook's limit, and Vitest leaves the process running.
  it("is stopped at once when the sandbox is disposed, rather than waited for", async () => {
    child.mode = "loading";

    const terrarium = await createTerrarium();
    const starting = Promise.allSettled([terrarium.startReferencePds()]);
    let line: string | undefined;

    await vi.waitFor(
      async () => {
        const [said] = await terrarium.events.list({ kinds: ["output"] });

        line = said?.kind === "output" ? said.data.line : undefined;
        expect(line).toBeDefined();
      },
      { timeout: 15_000 }
    );

    const asked = performance.now();

    await terrarium.dispose();

    // Well short of the five seconds it's given to stop on its own once it's ready, when it may have something to write.
    expect(performance.now() - asked).toBeLessThan(4000);
    await expect(starting).resolves.toMatchObject([
      {
        reason: { message: expect.stringMatching(/pds:reference.*disposed/su) }
      }
    ]);

    const pid = Number(
      /as process (?<pid>\d+)/u.exec(line ?? "")?.groups?.["pid"]
    );

    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).toThrow();
  }, 30_000);
});
