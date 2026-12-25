import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createTerrarium, type Terrarium } from "../terrarium";
import { PROCESS_HOOK_MS } from "./hooks";

/** A process that says what's in its environment, as a group host and as its console. */
const PROCESS = [
  process.execPath,
  fileURLToPath(new URL("./fixtures/group-host/process.js", import.meta.url))
];

/** What GitHub Actions, or whoever set up the job, puts in a test run's environment that a group host has no business with. */
const SECRETS = {
  GITHUB_TOKEN: "a job's token",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "another's identity",
  AWS_SECRET_ACCESS_KEY: "a cloud's",
  RUNNER_TOKEN: "a self-hosted runner's registration",
  NODE_OPTIONS: "--no-warnings"
};

/** A group host and its console are someone else's programs, or the pull request's own under test, and a CI job's environment has its secrets in it: handed all of it, either can send them anywhere, or print them. */
describe("the programs a sandbox starts for a group host", () => {
  let terrarium: Terrarium;

  const environment = async (url: string): Promise<Record<string, string>> =>
    (await (await terrarium.fetch(`${url}/environment`)).json()) as Record<
      string,
      string
    >;

  beforeAll(async () => {
    for (const [name, value] of Object.entries(SECRETS)) {
      vi.stubEnv(name, value);
    }

    // What says whose a process is, so GitHub's runner can stop one that a job left running, and that it's in CI at all.
    vi.stubEnv("RUNNER_TRACKING_ID", "github_1");
    vi.stubEnv("CI", "true");
    terrarium = await createTerrarium({
      groupHost: {
        command: PROCESS,
        console: PROCESS,
        env: { DATABASE_URL: "postgres://127.0.0.1/groups", CI: "1" }
      }
    });
  }, PROCESS_HOOK_MS);

  afterAll(async () => {
    await terrarium?.dispose();
    vi.unstubAllEnvs();
  }, PROCESS_HOOK_MS);

  it.each([
    ["host", "https://groups.terrarium.test/xrpc"],
    ["console", "https://groups.internal"]
  ])(
    "are handed what they need to run and what they're given, and none of the job's secrets: its %s",
    async (_, url) => {
      const given = await environment(url);

      for (const name of Object.keys(SECRETS)) {
        expect(given).not.toHaveProperty(name);
      }

      expect(given).toMatchObject({
        RUNNER_TRACKING_ID: "github_1",
        PORT: expect.stringMatching(/^\d+$/u),
        DATABASE_URL: "postgres://127.0.0.1/groups",
        // Given by name, over what's there.
        CI: "1"
      });
      // A command is found by it, `node` as often as not.
      expect(Object.keys(given).map((name) => name.toUpperCase())).toContain(
        "PATH"
      );
    }
  );

  // Changed, the host would answer where the sandbox doesn't ask, or reach the network rather than the sandbox: said, rather than quietly left out.
  it("can't be given what says where they are and what they reach", async () => {
    await expect(
      createTerrarium({
        groupHost: {
          command: PROCESS,
          env: { PORT: "80", HTTPS_PROXY: "http://proxy.example" }
        }
      })
    ).rejects.toThrow(/`env` can't set PORT, HTTPS_PROXY/u);
  });
});
