import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { PassThrough } from "node:stream";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from "vite-plus/test";
import { provision } from "../config";
import { startReference } from "../engines/reference";
import { echo, workerdLogs } from "../events";
import { inert } from "../inert";
import { serve } from "../serve";
import { PROCESS_HOOK_MS } from "./hooks";
import { freePorts } from "./ports";

/**
 * GitHub's runner reads a job's log for commands: `::error::…` marks a pull request, `::stop-commands::…` stops the rest being read, `::add-mask::…` hides lines. Terrarium prints what services answered and processes said, and in a run that reaches the real network whoever wrote that isn't whoever runs the job. So under GitHub Actions nothing it prints from outside may be a command, while anywhere else, and in the log itself, it's what was said.
 */

const { child } = vi.hoisted(() => ({
  /** What the stand-in for the reference PDS's process says. */
  child: { says: "" }
}));

vi.mock(import("node:child_process"), async (original) => {
  const real = await original();

  return {
    ...real,
    spawn: ((_command: string, _args: string[], options: object) =>
      real.spawn(
        process.execPath,
        [
          "-e",
          `process.stderr.write(${JSON.stringify(child.says)}, () => process.exit(3))`
        ],
        options
      )) as typeof real.spawn
  };
});

const CLI = fileURLToPath(new URL("../../dist/cli.mjs", import.meta.url));

/** Some of what a runner takes for a command. */
const COMMANDS = ["error", "add-mask", "stop-commands", "group"];

/**
 * The commands a runner finds in what a step printed, as actions/runner does at 55f52e5: each line as .NET's `StreamReader.ReadLine` has them, ended by `\n`, `\r` or `\r\n` (`ProcessInvoker.cs`, 513), then `::name …::` at its start once leading space is trimmed (`ActionCommand.cs`, 62–94), or the first `##[name …]` anywhere in it (132–164).
 */
const commandsIn = (printed: string): string[] =>
  printed.split(/\r\n|\r|\n/u).flatMap((line) => {
    const found =
      /^\s*::(?<name>[^ :]+)(?: .*?)?::/u.exec(line) ??
      /^(?:(?!##\[).)*##\[(?<name>[^ \]]+)[^\]]*\]/u.exec(line);
    const name = found?.groups?.["name"] ?? "";

    return COMMANDS.includes(name) ? [name] : [];
  });

const FORGED = [
  "::error::forged",
  "  \t::error file=a.ts,line=1::forged",
  "\u00A0::add-mask::the",
  "fine\n::stop-commands::x\nfine",
  "fine\r\n::error::forged",
  "progress 10%\r::error::forged",
  ":: ::\n::group::forged",
  "request GET x 400 Nope: ##[error]forged",
  "##[group]a ##[error]b",
  "###[error]forged"
];

describe("text printed under GitHub Actions", () => {
  beforeEach(() => {
    vi.stubEnv("GITHUB_ACTIONS", "true");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each(FORGED)("%j is no command", (text) => {
    // It is one as it stands, or this shows nothing.
    expect(commandsIn(text)).not.toEqual([]);
    expect(commandsIn(inert(text))).toEqual([]);
  });

  // Someone reads this to find out what went wrong, so what was there has to show, and what's no command stays as it was.
  it("still says what it said, and leaves alone what no runner would take for a command", () => {
    expect(inert("a\r::error::b ##[error]c")).toBe(
      String.raw`a\r::error::b ##\u005berror]c`
    );
    expect(inert("::error::a")).toBe(String.raw`\u003a:error::a`);

    for (const text of [
      "std::vector<int> a::b",
      "[::1]:2583",
      "## [heading]",
      "two\r\nlines\n"
    ]) {
      expect(inert(text)).toBe(text);
    }
  });

  // The CLI prints events as JSON for programs to read: it has to stay the same JSON.
  it("leaves JSON meaning what it meant", () => {
    const said = { line: "\r::error::a ##[error]b" };

    expect(JSON.parse(inert(JSON.stringify(said)))).toEqual(said);
  });

  // A developer's own terminal runs nothing it's shown.
  it("is as it was anywhere else", () => {
    vi.stubEnv("GITHUB_ACTIONS", undefined);

    for (const text of FORGED) {
      expect(inert(text)).toBe(text);
    }
  });

  // A Worker's console is printed as it comes, and it's where a service's answer often ends up.
  it("holds for a Worker's output, which the log keeps as it was", () => {
    const reported: unknown[] = [];
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const logs = workerdLogs((event) => {
      reported.push(event);
    });

    logs({ level: "warn", message: "a ##[error]b" });
    logs({ level: "info", message: "::error::c" });

    expect(
      commandsIn(
        [...error.mock.calls, ...log.mock.calls].flat().map(String).join("\n")
      )
    ).toEqual([]);
    expect(reported).toEqual([
      { kind: "output", data: { stream: "stderr", line: "a ##[error]b" } },
      { kind: "output", data: { stream: "stdout", line: "::error::c" } }
    ]);
  });

  // `TERRARIUM_REFERENCE_LOG` and `TERRARIUM_GROUP_HOST_LOG` pass on a process's output as it comes, which can be in the middle of a command.
  it("holds for a process's output passed on in pieces", async () => {
    const written: string[] = [];
    const output = new PassThrough();

    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      written.push(String(chunk));

      return true;
    });
    echo(output);

    for (const piece of ["a ##", "[error]b\r", "::error::c\n:", ":error::d"]) {
      output.write(piece);
    }

    output.end();
    await finished(output);
    vi.restoreAllMocks();

    // All of it, to the last line, which nothing ended.
    expect(written.join("")).toContain("error::d");
    expect(commandsIn(written.join(""))).toEqual([]);
  });

  // An error quotes what it was refused with, and a failing run prints the error.
  it("holds for an error that quotes a process or an answer", async () => {
    child.says = "loading\n::error::forged\n";

    const stopped = await startReference({
      secrets: { jwtSecret: "jwt", adminPassword: "admin", rotationKey: "00" },
      host: "127.0.0.1",
      port: 1,
      control: "http://127.0.0.1:1",
      report: () => {}
    }).then(() => "", String);

    expect(stopped).toContain("forged");
    expect(commandsIn(stopped)).toEqual([]);

    await using refusing = await serve(
      async () => new Response("no\n::error::forged", { status: 400 }),
      { host: "127.0.0.1", port: await freePorts() }
    );
    const refused = await provision(refusing.url, undefined, undefined, [
      "east"
    ]).then(() => "", String);

    expect(refused).toContain("forged");
    expect(commandsIn(refused)).toEqual([]);
  });

  it(
    "holds for what the CLI prints of the event log",
    async () => {
      if (!existsSync(CLI)) {
        throw new Error(
          `${CLI} is missing: build with \`vp pack\` before testing the CLI.`
        );
      }

      await using sandbox = await serve(
        async () => new Response("#1 request ##[error]forged\n::error::forged"),
        { host: "127.0.0.1", port: await freePorts() }
      );
      const printed = await new Promise<string>((resolve) => {
        execFile(
          process.execPath,
          [CLI, "events", "--url", sandbox.url],
          (_, stdout, stderr) => {
            resolve(`${stdout}${stderr}`);
          }
        );
      });

      expect(printed).toContain("forged");
      expect(commandsIn(printed)).toEqual([]);
    },
    PROCESS_HOOK_MS
  );
});
