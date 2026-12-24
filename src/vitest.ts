import * as v from "valibot";
import { beforeEach } from "vitest";
import {
  formatEvent,
  formatExpected,
  formatInFlight,
  isEvent,
  openLogs,
  type EventLog,
  type EventSummary,
  type TerrariumEvent
} from "./events";
import { inert } from "./inert";

/**
 * A failing Vitest test that brings its own evidence: what went wrong in the sandbox while it ran. Each test drops a mark in the sandbox's event log as it starts, labelled with its full name, and a test that fails gets the failed requests, refused PLC operations, crashes and stderr lines since that mark added to its errors, so the default reporter prints them beside the assertion and the JSON and JUnit reports keep them. A test that passes adds nothing.
 *
 *     // a setup file, or the top of a test file
 *     evidence(process.env.TERRARIUM_URL);
 */

/** How many of a test's failures, and of its stderr lines, are shown. The rest are counted, and a reader can ask the log for them. */
const FAILURES = 10;
const STDERR = 5;

/** As many events as a log keeps: every line a test's components printed, to count those on stderr. */
const ALL = 10_000;

/** An event log to read a test's evidence from: one in this process, or a sandbox's control API. */
interface Source {
  mark(label: string): Promise<number> | number;
  summary(since: number): Promise<EventSummary>;
  output(since: number): Promise<TerrariumEvent[]>;
  /** Where the sandbox is, when it's elsewhere: its events then include those of every other process using it. */
  readonly url?: string;
  /** How to read more since a mark. */
  more(label: string): string;
}

const local = (log: EventLog): Source => ({
  mark: (label) => log.mark(label).seq,
  summary: async (since) => log.summary({ since }),
  output: async (since) => log.list({ since, kinds: ["output"], limit: ALL }),
  more: (label) => `terrarium.events.list({ since: ${JSON.stringify(label)} })`
});

const markSchema = v.object({ seq: v.number() });
const eventsSchema = v.array(v.custom<TerrariumEvent>(isEvent));
const summarySchema = v.custom<EventSummary>(
  (value) =>
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "events") === "number" &&
    v.is(eventsSchema, Reflect.get(value, "failures"))
);

const remote = (url: string): Source => {
  const call = async <T>(
    schema: v.GenericSchema<unknown, T>,
    path: string,
    init?: RequestInit
  ): Promise<T> => {
    const response = await fetch(new URL(path, url), init);

    if (!response.ok) {
      throw new Error(
        `${url}${path} answered ${String(response.status)}: ${await response.text()}`
      );
    }

    return v.parse(schema, await response.json());
  };

  return {
    url,
    mark: async (label) =>
      (
        await call(markSchema, "/events/marks", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ label })
        })
      ).seq,
    summary: async (since) =>
      call(summarySchema, `/events/summary?since=${String(since)}`),
    output: async (since) =>
      call(
        eventsSchema,
        `/events?since=${String(since)}&kind=output&limit=${String(ALL)}`
      ),
    more: (label) =>
      `terrarium events --url ${url} --since ${JSON.stringify(label)}`
  };
};

/** The tests running in this process, each with the names of those that ran at any moment alongside it. */
const running = new Set<{ label: string; alongside: Set<string> }>();

/** What one sandbox saw since a test's mark: what went wrong first, then a count of the rest, then where to read more. */
const evidenceIn = async (
  source: Source,
  since: number,
  label: string,
  alongside: ReadonlySet<string>
): Promise<string> => {
  const [summary, output] = await Promise.all([
    source.summary(since),
    source.output(since)
  ]);
  const stderr = output.filter(
    (event) => event.kind === "output" && event.data.stream === "stderr"
  );
  /** Each line on stderr once, where it was first printed, with how many times it was: a process that prints the same lines for every request, as the reference PDS does in a dev server, would otherwise fill the last five, and push out a line printed between them. */
  const lines = new Map<string, { event: TerrariumEvent; times: number }>();

  for (const event of stderr) {
    const line = event.kind === "output" ? event.data.line : "";
    const seen = lines.get(line);

    if (seen) {
      seen.times += 1;
    } else {
      lines.set(line, { event, times: 1 });
    }
  }

  const shown = [
    ...summary.failures
      .slice(0, FAILURES)
      .map((event) => ({ event, times: 1 })),
    ...[...lines.values()].slice(-STDERR)
  ].toSorted((a, b) => a.event.seq - b.event.seq);
  const hidden =
    summary.failed -
    Math.min(summary.failures.length, FAILURES) +
    Math.max(lines.size - STDERR, 0);
  // Marks of tests this process didn't see start: in other processes, or the test's own.
  const marks = summary.marks.filter((mark) => !alongside.has(mark.label));
  const kinds = Object.entries(summary.kinds)
    .map(([kind, count]) => `${String(count)} ${kind}`)
    .join(", ");

  return [
    summary.first === undefined
      ? "The sandbox saw nothing during this test."
      : `During this test the sandbox saw ${String(summary.events)} event${summary.events === 1 ? "" : "s"} (#${String(summary.first)}–#${String(summary.last ?? summary.first)}: ${kinds}), ${String(summary.failed)} failed, ${String(stderr.length)} on stderr${shown.length > 0 ? ":" : "."}`,
    ...(summary.dropped === undefined
      ? []
      : [
          `The log no longer has this test's first ${String(summary.dropped)} events: it keeps the last 10,000.`
        ]),
    ...shown.map(
      ({ event, times }) =>
        `${formatEvent(event)}${times > 1 ? ` (×${String(times)})` : ""}`
    ),
    ...(hidden > 0 ? [`…and ${String(hidden)} more.`] : []),
    // Not failures, but what the test was waiting for may be one: a record it expected to be there.
    ...formatExpected(summary),
    ...formatInFlight(summary.inFlight),
    ...(alongside.size > 0
      ? [
          `Not only this test's: ${[...alongside].map((name) => JSON.stringify(name)).join(", ")} ran at the same time, so some of these may be theirs.`
        ]
      : []),
    ...(marks.length > 0
      ? [
          `Marks meanwhile: ${marks.map(({ seq, label: name }) => `#${String(seq)} ${JSON.stringify(name)}`).join(", ")}`
        ]
      : []),
    ...(source.url === undefined
      ? []
      : [
          `Other processes using the sandbox at ${source.url}, such as other test files, add their events here too.`
        ]),
    `More: ${source.more(label)}`
  ].join("\n");
};

/** What went wrong in the sandbox during a failed test, as an error: Vitest adds an error thrown by a test's `onTestFailed` to its others, which the reporters print and keep as they do the assertion's. An annotation can't be added once a test has failed. Without a stack, since where it was made says nothing about the test. */
const evidenceError = (seen: string): Error => {
  const message = inert(seen);

  return Object.assign(new Error(message), {
    name: "TerrariumEvents",
    stack: `TerrariumEvents: ${message}`
  });
};

/**
 * Give each test that fails the sandbox's account of what went wrong while it ran. Call it once, in a setup file or at the top of a test file: each test then drops a mark labelled with its full name in every sandbox open in this process as it starts (one it opens itself isn't read), and in the one whose control API is at `url` when given (as a sandbox `terrarium start`, `terrarium run` or the Vite plugin started); a test that fails gets what each saw since its mark added to its errors. With no sandbox open and no `url`, it does nothing.
 *
 * When tests overlap in time against one sandbox, their events can't be told apart: the evidence names the tests that ran alongside, and a sandbox reached by its `url` says that other processes' events are in it too.
 */
export const evidence = (url?: string): void => {
  const elsewhere = url === undefined || url === "" ? undefined : remote(url);

  beforeEach(async ({ task, onTestFailed, onTestFinished }) => {
    const label = task.fullTestName;
    const self = { label, alongside: new Set<string>() };

    for (const other of running) {
      other.alongside.add(label);
      self.alongside.add(other.label);
    }

    running.add(self);
    onTestFinished(() => {
      running.delete(self);
    });

    const sources = [
      ...[...openLogs].map(local),
      ...(elsewhere ? [elsewhere] : [])
    ];
    const marked = await Promise.all(
      sources.map(async (source) => {
        try {
          return { source, since: await source.mark(label) };
        } catch (error) {
          return { source, error };
        }
      })
    );

    onTestFailed(async () => {
      if (marked.length === 0) {
        return;
      }

      const blocks = await Promise.all(
        marked.map(async (each) => {
          try {
            if ("error" in each) {
              throw each.error;
            }

            return await evidenceIn(
              each.source,
              each.since,
              label,
              self.alongside
            );
          } catch (error) {
            return `Couldn't read the sandbox's event log${each.source.url === undefined ? "" : ` at ${each.source.url}`}: ${error instanceof Error ? error.message : String(error)}`;
          }
        })
      );

      throw evidenceError(
        blocks
          .map((block, index) =>
            blocks.length > 1
              ? `Sandbox ${String(index + 1)} of ${String(blocks.length)}: ${block}`
              : block
          )
          .join("\n\n")
      );
    });
  });
};
