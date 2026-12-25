import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { startServer, type Server } from "../server";
import { sandboxPorts } from "./ports";
import { PROCESS_HOOK_MS } from "./hooks";

/**
 * A failing test should arrive with its own evidence: whoever reads the failure, often an agent paying for every line, shouldn't have to know the event log exists, query it, and work out which events were that test's. So each failing test's report must carry what went wrong in the sandbox during that test and not the test before it, a passing test must add nothing, tests that overlapped must say their events can't be told apart rather than pass each other's off as their own, and nothing secret may be printed. Only a real Vitest run shows what its reporters print, so the fixture suite runs in one of its own.
 */

const FIXTURE = fileURLToPath(new URL("./fixtures/vitest/", import.meta.url));
const VITEST = fileURLToPath(
  new URL("../../node_modules/vitest/vitest.mjs", import.meta.url)
);
const REGISTER = new URL("../../dist/register.mjs", import.meta.url);

/**
 * How long a nested run may take. It's a Vitest of its own starting up, loading its config and, for a sandbox in its process, the sandbox's modules through Vite: 1.4–1.7 s on an idle machine, and up to 9.6 s in the full suite with every core kept busy, where the default ten-second hook timed out. Thirty seconds is three times the worst seen; past it the run is killed and the test says so, rather than leaving a hook timeout that doesn't say what it was waiting for.
 */
const NESTED_RUN_MS = 30_000;

/** A hook that runs the fixture: the nested run, with ten seconds more for starting a sandbox for it and reading its report. */
const HOOK_MS = NESTED_RUN_MS + 10_000;

interface Assertion {
  readonly fullName: string;
  readonly status: string;
  readonly failureMessages: readonly string[];
}

interface Run {
  /** What the default reporter printed. */
  readonly printed: string;
  /** What the JSON reporter wrote. */
  readonly json: string;
  readonly tests: ReadonlyMap<string, Assertion>;
  /** The evidence each failed test was given, by its full name. */
  readonly evidence: ReadonlyMap<string, string>;
}

/** Run the fixture suite in a Vitest of its own, with the default and JSON reporters, as a CI job would. */
const runFixture = async (
  secret: string,
  env: Readonly<Record<string, string>> = {}
): Promise<Run> => {
  const dir = await mkdtemp(join(tmpdir(), "terrarium-vitest-"));
  const report = join(dir, "report.json");
  // The outer run's own settings stay out of the inner one.
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !name.startsWith("VITEST") && name !== "FORCE_COLOR"
    )
  );

  try {
    const printed = await new Promise<string>((resolve, reject) => {
      execFile(
        process.execPath,
        [
          VITEST,
          "run",
          "--config",
          "vitest.config.ts",
          "--reporter=default",
          "--reporter=json",
          `--outputFile.json=${report}`
        ],
        {
          cwd: FIXTURE,
          env: { ...inherited, ...env, NO_COLOR: "1", EVIDENCE_SECRET: secret },
          timeout: NESTED_RUN_MS
        },
        // It fails, as the fixture means it to: only a run that had to be stopped is an error here.
        (error, stdout, stderr) => {
          if (error?.killed === true) {
            reject(
              new Error(
                `The nested Vitest run of ${FIXTURE} didn't finish in ${String(NESTED_RUN_MS)} ms, and was stopped. It printed:\n${stdout}${stderr}`
              )
            );
          } else {
            resolve(`${stdout}${stderr}`);
          }
        }
      );
    });
    const json = await readFile(report, "utf8");
    const results = (
      JSON.parse(json) as {
        testResults: { assertionResults: Assertion[] }[];
      }
    ).testResults.flatMap((file) => file.assertionResults);

    return {
      printed,
      json,
      tests: new Map(results.map((test) => [test.fullName, test])),
      evidence: new Map(
        results.flatMap((test) =>
          test.failureMessages
            .filter((message) => message.startsWith("TerrariumEvents: "))
            .map((message) => [test.fullName, message] as const)
        )
      )
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/** The fixture's tests' DIDs, each asked for in one test. */
const PASSES = "did:plc:passesaaaaaaaaaaaaaaaaaa";
const FAILS = "did:plc:failsaaaaaaaaaaaaaaaaaaa";
const OVERLAPS = "did:plc:overlapsaaaaaaaaaaaaaaaa";
const ALONGSIDE = "did:plc:alongsideaaaaaaaaaaaaaaa";

describe("a failing Vitest test's evidence", () => {
  describe("from a sandbox in the test's own process", () => {
    const secret = randomBytes(24).toString("base64url");
    let run: Run;

    beforeAll(async () => {
      // As in a job on GitHub's runners, which read what's printed for commands.
      run = await runFixture(secret, { GITHUB_ACTIONS: "true" });
    }, HOOK_MS);

    it("shows the refusal from the failing test's own window, and not the one from the test before it", () => {
      const evidence =
        run.evidence.get("the fixture fails after a refusal") ?? "";

      expect(evidence).toContain(
        `! request ?→plc GET plc.directory/${FAILS} 404`
      );
      expect(evidence).not.toContain(PASSES);
      expect(evidence).toContain("1 failed, 0 on stderr");
      // Not a failure, but it may be what the test was waiting for.
      expect(evidence).toContain(
        "\nrefused as the protocol expects: 1 HandleNotFound\n"
      );
      // Where to read more, by the mark the test dropped.
      expect(evidence).toContain(
        'More: terrarium.events.list({ since: "the fixture > fails after a refusal" })'
      );
      // Printed by the default reporter, beside the assertion that failed.
      expect(run.printed).toContain(evidence);
    });

    it("adds nothing for a passing test", () => {
      expect(
        run.tests.get("the fixture passes after a refusal")?.failureMessages
      ).toEqual([]);
      expect(
        run.tests.get("the fixture at the same time runs alongside")?.status
      ).toBe("passed");
      // Its refusal is in no one's evidence: it happened before any failing test began.
      expect(run.printed).not.toContain(PASSES);
      expect(run.evidence.size).toBe(6);
    });

    // A test that times out on a request the sandbox never answered has no failure in the log to show: what's still in flight is the evidence.
    it("shows what's still in flight when the test fails", () => {
      const evidence =
        run.evidence.get(
          "the fixture in this process fails while a request is still unanswered"
        ) ?? "";

      expect(evidence).toMatch(
        /^in flight over 2s: 1 waiting for an answer:\nwaiting for 2\.\ds: \?→app:stalls\.example\.test GET stalls\.example\.test\/feed$/mu
      );
      expect(run.printed).toContain(evidence);
    });

    // The reference PDS, in a dev server, prints the same lines for every first request: in five lines of stderr, they'd leave no room for the one that matters.
    it("shows a line printed over and over once, with how many times", () => {
      const evidence =
        run.evidence.get(
          "the fixture in this process fails after a process printed the same lines over and over"
        ) ?? "";

      expect(evidence).toContain("19 on stderr:");
      expect(evidence).toContain("stderr: the line that matters");
      expect(evidence).toContain("stderr: } (×3)");
      expect(evidence).toContain("…and 2 more.");
    });

    // A long run makes more events than the log keeps: evidence that has lost its start must say so, not pass what's left off as all of it.
    it("says when the log no longer has the start of the test", () => {
      const evidence =
        run.evidence.get(
          "the fixture in this process fails after more events than the log keeps"
        ) ?? "";

      expect(evidence).toMatch(
        /^The log no longer has this test's first \d+ events: it keeps the last 10,000\.$/mu
      );
    });

    it("says when another test ran at the same time, rather than passing its events off as the failing test's", () => {
      const evidence =
        run.evidence.get(
          "the fixture at the same time fails while another test runs"
        ) ?? "";

      expect(evidence).toContain(OVERLAPS);
      expect(evidence).toContain(ALONGSIDE);
      expect(evidence).toContain(
        `Not only this test's: "the fixture > at the same time > runs alongside" ran at the same time, so some of these may be theirs.`
      );
    });

    // A refusal is quoted in the job's log, where the runner would take a command in it for the job's own.
    it("prints nothing of a refusal that GitHub's runner would take for a command", () => {
      expect(
        run.evidence.get(
          "the fixture fails after a refusal that reads as a workflow command"
        )
      ).toContain(String.raw`Nope: ##\u005berror]forged\r::error::forged`);
      expect(run.printed).not.toMatch(/##\[error\]|[\r\n]\s*::error::forged/u);
    });

    it("never prints a token or a cookie, only a JWT's claims", () => {
      expect(run.evidence.get("the fixture fails after a refusal")).toContain(
        "[Bearer iss=did:plc:evidenceissuer aud=did:web:plc.directory; cookie]"
      );
      expect(run.printed).not.toContain(secret);
      expect(run.json).not.toContain(secret);
    });
  });

  describe("from a sandbox in another process, reached by its control API", () => {
    const secret = randomBytes(24).toString("base64url");
    let server: Server;
    let run: Run;

    beforeAll(async () => {
      if (!existsSync(REGISTER)) {
        throw new Error(
          `${REGISTER.href} is missing: build with \`vp pack\` before testing the preload.`
        );
      }

      server = await startServer(await sandboxPorts());
      // As `terrarium run "vp test"` runs a suite: preloaded, and told where the sandbox is.
      run = await runFixture(secret, {
        TERRARIUM_URL: server.url,
        NODE_OPTIONS: `--import ${REGISTER.href}`
      });
    }, HOOK_MS);

    afterAll(async () => {
      await server?.close();
    }, PROCESS_HOOK_MS);

    it("shows the refusal from the failing test's own window, and says the sandbox may hold other processes' events too", () => {
      const evidence =
        run.evidence.get("the fixture fails after a refusal") ?? "";

      expect(evidence).toContain(
        `! request preload→plc GET plc.directory/${FAILS} 404`
      );
      expect(evidence).not.toContain(PASSES);
      expect(evidence).toContain(
        `Other processes using the sandbox at ${server.url}, such as other test files, add their events here too.`
      );
      expect(evidence).toContain(
        `More: terrarium events --url ${server.url} --since "the fixture > fails after a refusal"`
      );
      expect(run.printed).toContain(evidence);
      expect(run.printed).not.toContain(secret);
      expect(run.json).not.toContain(secret);
    });
  });
});
