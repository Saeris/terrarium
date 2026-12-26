import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync
} from "node:fs";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { styleText } from "node:util";
import * as v from "valibot";
import { PRIVATE_FILE } from "./files";
import { inert } from "./inert";
import {
  redactHeaders,
  redactQuery,
  redactText,
  schemeOf,
  withoutTokens
} from "./redact";

/**
 * The sandbox's event log: one stream of what happened in it, for a person or an agent finding out why something went wrong without instrumenting anything. Every request the sandbox routes, with where it came from and went, its status, and why it was refused; each component starting, stopping and what it prints; the PLC directory's operations; what each host's firehose said and what Jetstream did with it; and marks a test drops in. Always on, and recorded where requests already pass, so looking doesn't change what's looked at.
 *
 * Each event is small and has a `seq`, so a reader asks for what it needs (since a mark, failures only, one component) and gets one line each, and only the event it asks for by `seq` comes with its headers and the body of a refusal. Secrets are taken out before an event is kept, wherever it came from (`clean`, and `./redact`): a token, cookie, DPoP proof or client assertion is noted as there, with a JWT's claims, never itself.
 */

/** What an event can be about. */
export const EVENT_KINDS = [
  "request",
  "lifecycle",
  "output",
  "plc",
  "firehose",
  "jetstream",
  "mark"
] as const;

export type EventKind = (typeof EVENT_KINDS)[number];

/**
 * Refusals that are the protocol working rather than anything going wrong, by the name a reader sees. Each is one every correct client meets and has an answer to:
 *
 * - `use_dpop_nonce`: a DPoP client's first request to a server, which it sends again with the nonce the refusal gave it.
 * - `ExpiredToken`: a token that had run out, which the client refreshes.
 * - `RecordNotFound` and `HandleNotFound`: a lookup whose answer is that there's none.
 * - `CursorTooOld`: Jetstream telling a client to backfill what it missed.
 * - `UpgradeRequired`: Jetstream asked with a plain `GET` whether it would take a subscription, which it would.
 */
export type ExpectedRefusal =
  | "use_dpop_nonce"
  | "ExpiredToken"
  | "RecordNotFound"
  | "HandleNotFound"
  | "CursorTooOld"
  | "UpgradeRequired";

/** A JWT's claims, as it said them, unverified: who made it, for whom, for which method, and when. Never the token. */
export interface Claims {
  readonly iss?: string;
  readonly sub?: string;
  readonly aud?: string;
  readonly lxm?: string;
  /** Seconds since the epoch, as the JWT has it. */
  readonly iat?: number;
  readonly exp?: number;
}

/** How a request said who it was, without the secret. */
export interface Auth {
  /** The `authorization` header's scheme: `Bearer`, `DPoP` or `Basic`. */
  readonly scheme?: string;
  /** Its token's claims, when it's a JWT. */
  readonly token?: Claims;
  /** A DPoP proof was sent: its `iat`. */
  readonly dpop?: Claims;
  /** An OAuth client assertion was sent in a form body (`client_assertion`): its claims. */
  readonly assertion?: Claims;
  /** Cookies were sent. */
  readonly cookie?: true;
}

export interface RequestData {
  readonly method: string;
  /** Its origin and path, with a token in the path taken out. The query is in its detail, likewise. */
  readonly url: string;
  /** The XRPC method, when it's a call to one. */
  readonly xrpc?: string;
  /** The answer's status. Left out when no answer came, as when the service it went to wasn't there. */
  readonly status?: number;
  /** Milliseconds until the answer's status and headers. */
  readonly ms: number;
  readonly auth?: Auth;
  /** Why it failed: an XRPC or OAuth error's name and message, a PLC refusal's message, the start of any other body, or what was thrown. */
  readonly error?: { readonly name?: string; readonly message?: string };
  /** What a handle or lexicon lookup was answered with: over DNS-over-HTTPS, `_atproto.<handle>` or `_lexicon.<domain>`, or a handle's `/.well-known/atproto-did`. Its DID, or null for none. */
  readonly lookup?: { readonly name: string; readonly did: string | null };
}

/** What only an event asked for by `seq` has: the query and the headers each way, with the values of those not known to be safe taken out, and why it was refused, in full. */
export interface RequestDetail {
  readonly query?: Readonly<Record<string, string>>;
  readonly requestHeaders: Readonly<Record<string, string>>;
  readonly responseHeaders?: Readonly<Record<string, string>>;
  /** The start of a refusal's body: of a JSON object, only its `error`, `message` and `error_description`, as JSON; of anything else, what it says, without the tokens in it. */
  readonly body?: string;
  /** How many other fields a JSON refusal had, when it had any and could be read whole. */
  readonly otherFields?: number;
}

export interface LifecycleData {
  /** `exited` is a process ending on its own, which is a crash; `lost` is a host whose firehose couldn't be followed again. */
  readonly state:
    | "starting"
    | "ready"
    | "stopping"
    | "stopped"
    | "exited"
    | "lost";
  /** Where it answers, once it's ready. */
  readonly url?: string;
  readonly code?: number | null;
  readonly message?: string;
}

export interface OutputData {
  /** `stderr` for a Worker's warnings and errors too. */
  readonly stream: "stdout" | "stderr";
  readonly line: string;
}

export interface PlcData {
  readonly did: string;
  /** `plc_operation` or `plc_tombstone`, when it was one. */
  readonly op?: string;
  /** Why the directory refused it, in its words. */
  readonly error?: string;
}

export interface FirehoseData {
  /** The frame's type: `#commit`, `#identity`, `#account`, or another Jetstream doesn't carry. */
  readonly type: string;
  /** The host's own sequence number for it. */
  readonly seq?: number;
  readonly did?: string;
  readonly rev?: string;
  /** A commit's operations, as `create <collection>/<rkey>`: the first ten. */
  readonly ops?: readonly string[];
  /** How many more it had. */
  readonly more?: number;
  /** What Jetstream did with it: passed it on to its subscribers, held it back while paused, ignored it for an ignored DID, rejected it for coming from a host that doesn't speak for the account, as a relay would, or skipped a frame it doesn't carry. */
  readonly jetstream: "delivered" | "held" | "ignored" | "rejected" | "skipped";
  /** Why it was rejected, or why an `#identity` was carried without its handle. */
  readonly reason?: string;
}

export interface JetstreamData {
  readonly action:
    | "paused"
    | "resumed"
    | "ignored"
    | "heeded"
    | "subscribed"
    | "unsubscribed";
  readonly did?: string;
  /** How many held events a resume delivered. */
  readonly released?: number;
  /** What a subscriber asked for. */
  readonly filter?: Readonly<Record<string, unknown>>;
  /** How many events a subscriber was sent before it went. */
  readonly delivered?: number;
}

export interface MarkData {
  readonly label: string;
}

interface Payloads {
  readonly request: RequestData;
  readonly lifecycle: LifecycleData;
  readonly output: OutputData;
  readonly plc: PlcData;
  readonly firehose: FirehoseData;
  readonly jetstream: JetstreamData;
  readonly mark: MarkData;
}

interface Base<K extends EventKind> {
  /** Its place in the log, from 1, never reused: what a reader asks for more after. */
  readonly seq: number;
  /** When it happened, in milliseconds since the epoch, by the sandbox's clock (its Node process's): for a request, when it reached the sandbox. */
  readonly time: number;
  readonly kind: K;
  /** The component it came from: `pds:alice`, `pds:reference`, `host:groups`, `console:groups`, `plc`, `jetstream`, `terrarium`, or for a request, the interceptor it came through when nothing more is known (`msw`, `playwright`, `preload`, `proxy`, `worker`, `local`). */
  readonly from?: string;
  /** The component it went to: one of those, or `appview`, `slingshot`, `cdn`, `identity` (handle and lexicon lookups), `app:<host>` (a mounted app), `network` (let out to the real one), `refused` (an address the sandbox doesn't own, refused), or `none` (a sandbox address nothing answers at). */
  readonly to?: string;
  /** Present when it went wrong: a request answered 400 or more, other than as the protocol expects (`expected`), or never answered; a refused PLC operation; a process that exited on its own. */
  readonly failed?: true;
  /** Present, and `failed` not, when a request was refused as the protocol expects: which refusal it was. */
  readonly expected?: ExpectedRefusal;
  readonly data: Payloads[K];
}

/** One thing that happened in the sandbox. */
export type TerrariumEvent = {
  readonly [K in EventKind]: Base<K> &
    (K extends "request" ? { readonly detail?: RequestDetail } : unknown);
}[EventKind];

/** An event to record: its `seq` is given to it, and its `time` is now unless it says otherwise. */
export type NewEvent = TerrariumEvent extends infer E
  ? E extends TerrariumEvent
    ? Omit<E, "seq" | "time"> & { readonly time?: number }
    : never
  : never;

/** An event a component reports about itself, which its reporter says is from it. */
export type Report = NewEvent extends infer E
  ? E extends NewEvent
    ? Omit<E, "from">
    : never
  : never;

export type Reporter = (event: Report) => void;

/** Which events to read. Every filter given must match. */
export interface EventQuery {
  /** Only events after this one: a `seq`, or the label of a mark (its latest). */
  readonly since?: number | string | undefined;
  /** Only events before this one: a `seq`, or the label of a mark (its latest). */
  readonly until?: number | string | undefined;
  readonly kinds?: readonly EventKind[] | undefined;
  /** Only events from or to this component. `pds` matches every PDS, `host` every group host. */
  readonly component?: string | undefined;
  /** Only events that went wrong. */
  readonly failed?: boolean | undefined;
  /** Only requests refused as the protocol expects, which `failed` leaves out. */
  readonly expected?: boolean | undefined;
  /** At most this many, the latest: 50 when left out. */
  readonly limit?: number | undefined;
}

/** A request the sandbox hasn't finished with, as it stands now. */
export interface InFlight {
  /** When it reached the sandbox, by the sandbox's clock. */
  readonly time: number;
  readonly from?: string;
  /** Where it went, as far as the router has found out. */
  readonly to: string;
  readonly method: string;
  /** Its origin and path, as its event has them. */
  readonly url: string;
  /** `waiting` for its answer, or `answered` and still being written to the browser that asked, by the proxy for browsers. */
  readonly phase: "waiting" | "answered";
  /** Its event, once it's answered. */
  readonly seq?: number;
  /** Milliseconds it has been in its phase: since it arrived, or since it was answered. */
  readonly ms: number;
}

export interface EventSummary {
  /** The first and last `seq` it covers, when there are any. */
  readonly first?: number;
  readonly last?: number;
  /** How many events after `since` the log no longer keeps: it keeps the last 10,000. */
  readonly dropped?: number;
  readonly events: number;
  readonly kinds: Readonly<Partial<Record<EventKind, number>>>;
  readonly requests: {
    readonly total: number;
    readonly failed: number;
    /** Let out to the real network. */
    readonly network: number;
    /** Refused for being addressed somewhere the sandbox doesn't own. */
    readonly refused: number;
  };
  /** Requests refused as the protocol expects, which aren't counted as failed: how many of each refusal, when there were any. Many of one can still be a client not learning from it. */
  readonly expected?: Readonly<Partial<Record<ExpectedRefusal, number>>>;
  /** Every event that went wrong. */
  readonly failed: number;
  /** The last twenty of them, without their detail. */
  readonly failures: readonly TerrariumEvent[];
  readonly marks: ReadonlyArray<{
    readonly seq: number;
    readonly label: string;
  }>;
  /** Requests in flight for over two seconds now, whatever the query: how many in each phase, and the oldest five. */
  readonly inFlight: {
    readonly waiting: number;
    readonly answered: number;
    readonly oldest: readonly InFlight[];
  };
}

export interface EventLog {
  /** Add an event. */
  record(event: NewEvent): TerrariumEvent;
  /** Add an event that's still being put together, such as a request whose refusal is being read. It takes its place in the log now, and reads wait a moment for it. Returns the `seq` it will have. */
  recordLater(event: Promise<NewEvent | undefined>): number;
  /** Count a request as in flight until the function this returns is called, with its event's `seq` once it's answered, or with nothing when it failed: what `observe` does for each request it sends on. */
  begin(
    request: Request,
    from: string | undefined,
    trace: Trace
  ): (seq?: number) => void;
  /** Keep a request in flight once it's answered, until the function this returns is called: the proxy for browsers keeps each one until its answer has been written to the browser's connection, or the connection has closed. */
  hold(request: Request): () => void;
  /** The requests the sandbox hasn't finished with, oldest first: each from when it reaches the sandbox until it's answered, or for one the proxy for browsers holds, until its answer is delivered. Kept in memory only, never in the log. */
  inFlight(): InFlight[];
  /** Drop a labelled mark into the log, as a test does when it starts, so its events can be read since the mark. */
  mark(label: string): TerrariumEvent;
  /** Events, oldest first, without their detail. */
  list(query?: EventQuery): Promise<TerrariumEvent[]>;
  /** One event, in full. */
  get(seq: number): Promise<TerrariumEvent | undefined>;
  /** How many events of each kind, how many requests failed, and the latest failures. `kinds`, `failed`, `expected` and `limit` play no part. */
  summary(query?: EventQuery): Promise<EventSummary>;
  /** Write out what hasn't been yet. */
  flush(): void;
  /** Write out what hasn't been yet, and then never write to the file again: its directory may be removed from now on, or be another sandbox's. What's recorded after is kept in memory, to be read as before. */
  closeFile(): void;
}

/** How many events to keep, in memory and in the file. */
const RETAIN = 10_000;

/** How much of a refusal's body to read. */
const BODY_CAP = 4096;

/** How long a read waits for requests still being recorded, such as one whose refusal's body is still arriving. */
const SETTLE_MS = 100;

const DEFAULT_LIMIT = 50;

/**
 * How long a request has to be in flight before a summary lists it. The slowest answer in Terrarium's own suite, on a machine with every core busy, took 0.42 s (the reference PDS checking a password), so two seconds is past any ordinary request and still short of Vitest's five-second test timeout. Streams never count against it: a WebSocket, a firehose or a Jetstream subscription isn't a request the router waits on, and a streamed body's request is answered once its headers are.
 */
const IN_FLIGHT_MS = 2000;

/** How many of the requests in flight a summary lists. */
const IN_FLIGHT_SHOWN = 5;

export const isEvent = (value: unknown): value is TerrariumEvent =>
  typeof value === "object" &&
  value !== null &&
  typeof Reflect.get(value, "seq") === "number" &&
  typeof Reflect.get(value, "kind") === "string";

/** What `file` kept, its last `RETAIN` events, written back as only those. */
const reopen = (file: string): TerrariumEvent[] => {
  const kept = existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .slice(-RETAIN)
        .flatMap((line) => {
          try {
            const parsed: unknown = JSON.parse(line);

            // Cleaned again, since an older Terrarium kept more than this one does.
            // oxlint-disable-next-line eslint/no-use-before-define -- called only once the module has loaded.
            return isEvent(parsed) ? [clean(parsed)] : [];
          } catch {
            // A line cut short when the sandbox was stopped mid-write.
            return [];
          }
        })
        // Written as each was ready, which for a request whose refusal was being read can be after events that came later.
        .toSorted((a, b) => a.seq - b.seq)
    : [];

  writeFileSync(
    file,
    kept.map((event) => `${JSON.stringify(event)}\n`).join(""),
    { mode: PRIVATE_FILE }
  );

  return kept;
};

/** A request in flight, as the log keeps it: where it's gone is read from its trace as it's asked for. */
interface Flight {
  readonly time: number;
  readonly from: string | undefined;
  readonly trace: Trace;
  seq?: number;
  answered?: number;
}

/** The detail of each request `observe` records, worked out when it's first read rather than for every request, whether or not anyone reads it. */
const lazyDetail = new WeakMap<NewEvent, () => RequestDetail>();

/** An event as the log keeps it: what reads filter on, in one shape for every event however it was made, beside the event itself, exactly as it was recorded, and a request's detail until it's read. Events come in many shapes, since what each says is there only when it has something to say, and every read went through each of them. */
interface Kept {
  readonly seq: number;
  readonly kind: EventKind;
  readonly from: string | undefined;
  readonly to: string | undefined;
  readonly failed: boolean;
  readonly expected: ExpectedRefusal | undefined;
  /** The event, with its detail once that has been read. */
  event: TerrariumEvent;
  /** Its detail, still to be worked out. */
  detail: (() => RequestDetail) | undefined;
}

const keptOf = (event: TerrariumEvent): Kept => ({
  seq: event.seq,
  kind: event.kind,
  from: event.from,
  to: event.to,
  failed: event.failed === true,
  expected: event.expected,
  event,
  detail: undefined
});

/** A kept event in full: its detail worked out, once, last, where it was recorded. */
const inFull = (entry: Kept): TerrariumEvent => {
  if (entry.detail !== undefined) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only a request's event has a detail to work out.
    entry.event = { ...entry.event, detail: entry.detail() } as TerrariumEvent;
    entry.detail = undefined;
  }

  return entry.event;
};

const withoutDetail = (event: TerrariumEvent): TerrariumEvent => {
  if (event.kind !== "request" || event.detail === undefined) {
    return event;
  }

  const { detail: _, ...rest } = event;

  return rest;
};

/**
 * An event log, kept in memory, the last 10,000 events. With a `file`, everything it keeps is written there too, a line each, and read back when it starts again: a sandbox restarted from its directory goes on from the `seq` it stopped at.
 */
export const createEventLog = (file?: string): EventLog => {
  const events: Kept[] = file === undefined ? [] : reopen(file).map(keptOf);
  const pending = new Set<Promise<unknown>>();
  /** The requests in flight, by the request, oldest first: a map's order is the order they came in. Only ever added to and taken from as each request goes by, so keeping it never makes a request wait. */
  const flights = new Map<Request, Flight>();
  /** The requests the proxy for browsers is still to deliver the answers to. */
  const held = new WeakSet<Request>();
  let next = (events.at(-1)?.seq ?? 0) + 1;
  /** Events still to be written, in the order they were kept. */
  let queued: Kept[] = [];
  let flushing: NodeJS.Immediate | undefined;
  /** Whether the file is given up (`closeFile`): nothing is written to it again. */
  let fileClosed = false;
  /** Whether it has been said that the file can't be written. */
  let unwritten = false;
  /** Lines written since the file was last written whole. */
  let written = events.length;

  const flush = (): void => {
    flushing = undefined;

    if (file === undefined || fileClosed || queued.length === 0) {
      return;
    }

    // Written whole again once it's twice what's kept, so it never grows past that.
    if (written + queued.length > RETAIN * 2) {
      writeFileSync(
        file,
        events.map((entry) => `${JSON.stringify(inFull(entry))}\n`).join(""),
        { mode: PRIVATE_FILE }
      );
      written = events.length;
    } else {
      appendFileSync(
        file,
        queued.map((entry) => `${JSON.stringify(inFull(entry))}\n`).join(""),
        { mode: PRIVATE_FILE }
      );
      written += queued.length;
    }

    queued = [];
  };

  /** The write that follows a burst of events, which nothing waits on, so nothing would catch it failing and it would end the process. What it didn't write stays queued for the next. */
  const flushQueued = (): void => {
    try {
      flush();
    } catch (error) {
      if (!unwritten) {
        unwritten = true;
        console.error(
          `Terrarium couldn't write to ${String(file)}, so for now the event log is only in memory. It tries again with each event, and won't say so again: ${String(error)}`
        );
      }
    }
  };

  /** Keep an event at `seq`: after every event before it, which is at the end unless it was put together later than the events after it. */
  const keep = (event: NewEvent, seq: number): TerrariumEvent => {
    const { time = Date.now(), ...rest } = event;
    // `seq` and `time` first, where a reader of the JSON looks.
    // oxlint-disable-next-line eslint/no-use-before-define -- called only once the module has loaded.
    const recorded = clean({ seq, time, ...rest });
    const entry = keptOf(recorded);
    const after = events.findLastIndex((each) => each.seq < seq) + 1;

    entry.detail = lazyDetail.get(event);

    if (after === events.length) {
      events.push(entry);
    } else {
      events.splice(after, 0, entry);
    }

    // A tenth over at a time, rather than one at a time.
    if (events.length > RETAIN * 1.1) {
      events.splice(0, events.length - RETAIN);
    }

    if (file !== undefined && !fileClosed) {
      // Together, after whatever is running now: one write for a burst of events, not one each.
      queued.push(entry);
      flushing ??= setImmediate(flushQueued);
    }

    return recorded;
  };

  const record = (event: NewEvent): TerrariumEvent => {
    next += 1;

    return keep(event, next - 1);
  };

  /** Keep an event still being put together in `pending` until it's recorded. */
  const track = async (recording: Promise<void>): Promise<void> => {
    pending.add(recording);

    try {
      await recording;
    } finally {
      pending.delete(recording);
    }
  };

  const settled = async (): Promise<void> => {
    if (pending.size === 0) {
      return;
    }

    let timer: NodeJS.Timeout | undefined;

    await Promise.race([
      Promise.allSettled(pending),
      new Promise((resolve) => {
        timer = setTimeout(resolve, SETTLE_MS);
        timer.unref();
      })
    ]);
    clearTimeout(timer);
  };

  /** The `seq` a bound names: itself, or its mark's. */
  const seqOf = (bound: number | string): number => {
    if (typeof bound === "number") {
      return bound;
    }

    const found = events.findLast(
      ({ kind, event }) =>
        kind === "mark" && event.kind === "mark" && event.data.label === bound
    );
    const first = events[0]?.seq ?? 1;

    if (!found) {
      throw new Error(
        first > 1
          ? `There's no mark called ${bound} in the log, which keeps the last 10,000 events (from #${String(first)} now): it may have been dropped.`
          : `There's no mark called ${bound}.`
      );
    }

    return found.seq;
  };

  const inFlight = (): InFlight[] => {
    const now = Date.now();

    return [...flights].map(
      ([request, { time, from, trace, seq, answered }]) => {
        const url = new URL(request.url);

        return {
          time,
          ...(from !== undefined && { from }),
          to: trace.to,
          method: request.method,
          url: withoutTokens(`${url.origin}${url.pathname}`),
          phase: answered === undefined ? "waiting" : "answered",
          ...(seq !== undefined && { seq }),
          ms: now - (answered ?? time)
        };
      }
    );
  };

  const within = ({ since, until, component }: EventQuery): Kept[] => {
    const after = since === undefined ? 0 : seqOf(since);
    const before = until === undefined ? Infinity : seqOf(until);
    const involves = (name: string | undefined): boolean =>
      name !== undefined &&
      component !== undefined &&
      (name === component || name.startsWith(`${component}:`));

    return events.filter(
      (entry) =>
        entry.seq > after &&
        entry.seq < before &&
        (component === undefined || involves(entry.from) || involves(entry.to))
    );
  };

  const flushNow = (): void => {
    if (flushing) {
      clearImmediate(flushing);
    }

    flush();
  };

  return {
    record,
    recordLater(event) {
      // Its place is now, when it happened, not whenever it's ready.
      const seq = next;

      next += 1;
      void track(
        (async (): Promise<void> => {
          try {
            const ready = await event;

            if (ready) {
              keep(ready, seq);
            }
          } catch {
            // An event that couldn't be put together is left out, rather than failing whatever it was about.
          }
        })()
      );

      return seq;
    },
    begin(request, from, trace) {
      const flight: Flight = { time: Date.now(), from, trace };

      flights.set(request, flight);

      return (seq) => {
        if (seq !== undefined && held.has(request)) {
          flight.seq = seq;
          flight.answered = Date.now();
        } else if (flights.get(request) === flight) {
          flights.delete(request);
        }
      };
    },
    hold(request) {
      held.add(request);

      return () => {
        held.delete(request);

        // Still waiting for its answer, it's still the sandbox's to finish.
        if (flights.get(request)?.answered !== undefined) {
          flights.delete(request);
        }
      };
    },
    inFlight,
    mark: (label) => record({ kind: "mark", data: { label } }),
    async list(query = {}) {
      await settled();

      const { kinds, failed, expected, limit = DEFAULT_LIMIT } = query;

      return within(query)
        .filter(
          (entry) =>
            (kinds === undefined ||
              kinds.length === 0 ||
              kinds.includes(entry.kind)) &&
            (failed !== true || entry.failed) &&
            (expected !== true || entry.expected !== undefined)
        )
        .slice(-limit)
        .map(({ event }) => withoutDetail(event));
    },
    async get(seq) {
      await settled();

      const [first] = events;
      // Where it is when no line of the file was lost.
      const at = first && events[seq - first.seq];
      const found =
        at?.seq === seq ? at : events.find((entry) => entry.seq === seq);

      return found && inFull(found);
    },
    async summary(query = {}) {
      await settled();

      const covered = within(query);
      const kinds: Partial<Record<EventKind, number>> = {};
      const requests = { total: 0, failed: 0, network: 0, refused: 0 };
      const failures = covered.filter((entry) => entry.failed);
      const expected: Partial<Record<ExpectedRefusal, number>> = {};
      const dropped =
        query.since === undefined
          ? 0
          : (events[0]?.seq ?? 0) - seqOf(query.since) - 1;
      const stuck = inFlight().filter(
        ({ time }) => Date.now() - time > IN_FLIGHT_MS
      );

      for (const entry of covered) {
        kinds[entry.kind] = (kinds[entry.kind] ?? 0) + 1;

        if (entry.kind === "request") {
          requests.total += 1;
          requests.failed += entry.failed ? 1 : 0;
          requests.network += entry.to === "network" ? 1 : 0;
          requests.refused += entry.to === "refused" ? 1 : 0;

          if (entry.expected !== undefined) {
            expected[entry.expected] = (expected[entry.expected] ?? 0) + 1;
          }
        }
      }

      return {
        ...(covered.length > 0 && {
          first: covered[0]?.seq ?? 0,
          last: covered.at(-1)?.seq ?? 0
        }),
        ...(dropped > 0 && { dropped }),
        events: covered.length,
        kinds,
        requests,
        ...(Object.keys(expected).length > 0 && { expected }),
        failed: failures.length,
        failures: failures.slice(-20).map(({ event }) => withoutDetail(event)),
        marks: covered.flatMap(({ kind, event }) =>
          kind === "mark" && event.kind === "mark"
            ? [{ seq: event.seq, label: event.data.label }]
            : []
        ),
        inFlight: {
          waiting: stuck.filter(({ phase }) => phase === "waiting").length,
          answered: stuck.filter(({ phase }) => phase === "answered").length,
          oldest: stuck.slice(0, IN_FLIGHT_SHOWN)
        }
      };
    },
    flush: flushNow,
    closeFile() {
      try {
        flushNow();
      } finally {
        fileClosed = true;
      }
    }
  };
};

/** The event logs of the sandboxes open in this process, for `@saeris/terrarium/vitest` to mark and read without being handed a sandbox. */
export const openLogs = new Set<EventLog>();

/** A reporter for one component: what it reports is recorded as from it. */
export const reporter =
  (log: Pick<EventLog, "record">, from: string): Reporter =>
  (event) =>
    log.record({ ...event, from });

/** A stream's chunks as lines, each reported as the component's output. A line still unfinished when the stream ends isn't. */
export const outputLines = (
  report: Reporter,
  stream: OutputData["stream"]
): ((chunk: Buffer | string) => void) => {
  let rest = "";

  return (chunk) => {
    const lines = `${rest}${String(chunk)}`.split(/\r?\n/u);

    rest = lines.pop() ?? "";

    for (const line of lines) {
      if (line !== "") {
        report({ kind: "output", data: { stream, line } });
      }
    }
  };
};

/** Print what a component does as it comes, on this process's stderr, as the settings that show a component's own logs ask: a line at a time, since a command GitHub's runner would read could be in two chunks. */
export const echo = (from: Readable): void => {
  createInterface({ input: from }).on("line", (line) => {
    process.stderr.write(`${inert(line)}\n`);
  });
};

/** What Miniflare hands a Worker's `console` output and `workerd`'s own messages to: each one reported, and still printed as Miniflare prints them, through `console`, so whatever manages this process's console (a test runner, which keeps a passing run quiet) still does. Written straight to the process's streams they went round it, and every Worker's warnings landed in every test run's output. */
export const workerdLogs =
  (report: Reporter) =>
  ({ level, message }: { level: string; message: string }): void => {
    report({
      kind: "output",
      data: {
        stream: level === "error" || level === "warn" ? "stderr" : "stdout",
        line: message
      }
    });

    // As Miniflare prints them when no one else takes them: errors and warnings in red.
    if (level === "error" || level === "warn") {
      // oxlint-disable-next-line eslint/no-console -- the Worker's own console, passed on to this process's as Miniflare passes it.
      console.error(
        styleText("red", inert(message), { stream: process.stderr })
      );
    } else {
      // oxlint-disable-next-line eslint/no-console -- likewise.
      console.log(inert(message));
    }
  };

/** A JWT's claims, unverified, or nothing if it isn't one. */
export const claimsOf = (
  token: string | null | undefined
): Claims | undefined => {
  const payload = token?.split(".")[1];

  if (payload === undefined || token?.split(".").length !== 3) {
    return undefined;
  }

  try {
    const said: unknown = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8")
    );

    if (typeof said !== "object" || said === null) {
      return undefined;
    }

    const claims: Record<string, string | number> = {};

    for (const name of ["iss", "sub", "aud", "lxm"] as const) {
      const value: unknown = Reflect.get(said, name);

      if (typeof value === "string") {
        claims[name] = value;
      } else if (Array.isArray(value)) {
        claims[name] = value.join(" ");
      }
    }

    for (const name of ["iat", "exp"] as const) {
      const value: unknown = Reflect.get(said, name);

      if (typeof value === "number") {
        claims[name] = value;
      }
    }

    return claims;
  } catch {
    return undefined;
  }
};

const authOf = (headers: Headers): Auth | undefined => {
  const authorization = headers.get("authorization");
  const scheme = schemeOf(authorization);
  const claims = claimsOf(authorization?.split(" ")[1]);
  const dpop = headers.get("dpop");
  const proof = claimsOf(dpop);
  const auth: Auth = {
    ...(scheme !== undefined && { scheme }),
    ...(claims && { token: claims }),
    ...(dpop !== null && {
      dpop: proof?.iat === undefined ? {} : { iat: proof.iat }
    }),
    ...(headers.has("cookie") && { cookie: true })
  };

  return Object.keys(auth).length > 0 ? auth : undefined;
};

/** Wait for a promise that may reject, and not mind if it does. */
const quietly = async (promise: Promise<unknown>): Promise<void> => {
  try {
    await promise;
  } catch {
    // Nothing to do about it.
  }
};

/** At most `cap` bytes of a body, as text; the rest is left unread. */
const readCapped = async (
  body: ReadableStream<Uint8Array>,
  cap: number
): Promise<string> => {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;

  try {
    while (size < cap) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- a stream's chunks come one after another.
      const { done, value } = await reader.read();

      if (done) {
        break;
      }

      chunks.push(value);
      size += value.byteLength;
    }
  } catch {
    // A body that broke off: what came is what there is.
  }

  // The rest is left unread: this is a copy, and the real reader has its own. Not waited for, since a copy's cancel settles only once the original's reader is done too.
  void quietly(reader.cancel());

  return new TextDecoder().decode(Buffer.concat(chunks).subarray(0, cap));
};

/** The claims of an OAuth client assertion in a form body, read from a copy, so the request's own body is untouched. */
const assertionOf = (
  request: Request
): Promise<Claims | undefined> | undefined => {
  if (
    request.method !== "POST" ||
    request.body === null ||
    !(request.headers.get("content-type") ?? "").startsWith(
      "application/x-www-form-urlencoded"
    )
  ) {
    return undefined;
  }

  // Copied now, before whoever answers the request reads it.
  const copy = request.clone().body;

  return (async (): Promise<Claims | undefined> => {
    try {
      const form = new URLSearchParams(
        await readCapped(copy ?? new ReadableStream(), 64 * 1024)
      );

      return claimsOf(form.get("client_assertion"));
    } catch {
      return undefined;
    }
  })();
};

/** The fields XRPC and OAuth say why they refused in: all that's kept of a JSON refusal, since the rest can hand back what was refused. */
const REASONS = ["error", "message", "error_description"] as const;

const objectSchema = v.record(v.string(), v.unknown());

/** Why a JSON object refused, and how many fields it has besides, or nothing if `text` isn't one. One cut short is looked through for the reasons, since it doesn't parse, and what else it had can't be counted. */
const reasonsIn = (
  text: string,
  cut: boolean
):
  | {
      readonly reasons: Partial<Record<(typeof REASONS)[number], string>>;
      readonly others?: number;
    }
  | undefined => {
  // Only what looks like a JSON object is parsed: a parse that fails, on every plain-text refusal, costs more than the rest of recording.
  if (!text.trimStart().startsWith("{")) {
    return undefined;
  }

  const reasons: Partial<Record<(typeof REASONS)[number], string>> = {};

  try {
    const said = v.parse(objectSchema, JSON.parse(text));
    const names = Object.keys(said);

    for (const name of names) {
      const reason = REASONS.find((each) => each === name);
      const value = said[name];

      if (reason !== undefined && typeof value === "string") {
        reasons[reason] = redactText(value);
      }
    }

    return { reasons, others: names.length - Object.keys(reasons).length };
  } catch {
    if (!cut) {
      return undefined;
    }
  }

  for (const name of REASONS) {
    const found = new RegExp(
      `"${name}"\\s*:\\s*(?<value>"(?:[^"\\\\]|\\\\.)*")`,
      "u"
    ).exec(text)?.groups?.["value"];

    if (found !== undefined) {
      try {
        reasons[name] = redactText(String(JSON.parse(found)));
      } catch {
        // Not a string JSON has.
      }
    }
  }

  return { reasons };
};

/** What's kept of a refusal's body: why it refused, and the body itself without what's secret in it. */
const refusalIn = (
  text: string,
  cut: boolean
): {
  error: { readonly name?: string; readonly message?: string };
  body: string;
  otherFields?: number;
} => {
  const said = reasonsIn(text, cut);

  if (said === undefined) {
    const body = redactText(text);

    return { error: { message: body.trim().slice(0, 300) }, body };
  }

  const { reasons, others = 0 } = said;
  const { error: name, message = reasons.error_description } = reasons;

  return {
    error:
      name === undefined && message === undefined
        ? { message: "JSON with no reason in it" }
        : {
            ...(name !== undefined && { name }),
            ...(message !== undefined && { message: message.slice(0, 500) })
          },
    body: JSON.stringify(reasons),
    ...(others > 0 && { otherFields: others })
  };
};

/** Whether a body that long was cut short as it was read. */
const wasCut = (body: string): boolean => Buffer.byteLength(body) >= BODY_CAP;

/** Why a response refused, from a copy of its body: an XRPC, OAuth or PLC error, or the start of whatever it said. */
const refusalOf = async (
  response: Response
): Promise<ReturnType<typeof refusalIn>> => {
  const body = await readCapped(
    response.body ?? new ReadableStream(),
    BODY_CAP
  );

  return refusalIn(body, wasCut(body));
};

const withoutScheme = ({ scheme: _, ...auth }: Auth): Auth => auth;

/** A request's data, without what's secret in it: the same object when there's nothing to take out, as for nearly every request. */
const cleanData = (data: RequestData): RequestData => {
  const url = withoutTokens(data.url);
  const { auth, error, lookup } = data;
  const name = error?.name === undefined ? undefined : redactText(error.name);
  const message = error?.message;
  // An older Terrarium kept the start of a JSON refusal it found no reason in, whatever that was.
  const said =
    message === undefined
      ? undefined
      : message.startsWith("{")
        ? refusalIn(message, true).error.message
        : redactText(message);
  const did = lookup?.did ? redactText(lookup.did) : lookup?.did;
  // It took a key sent as the whole header for its scheme, too.
  const schemed =
    auth?.scheme === undefined ||
    schemeOf(`${auth.scheme} token`) !== undefined;

  return url === data.url &&
    name === error?.name &&
    said === message &&
    did === lookup?.did &&
    schemed
    ? data
    : {
        ...data,
        url,
        ...(!schemed && { auth: withoutScheme(auth) }),
        ...(error && {
          error: {
            ...(name !== undefined && { name }),
            ...(said !== undefined && { message: said })
          }
        }),
        ...(lookup && did !== undefined && { lookup: { ...lookup, did } })
      };
};

const bodyOf = (text: string): Pick<RequestDetail, "body" | "otherFields"> => {
  const { error: _, ...kept } = refusalIn(text, wasCut(text));

  return kept;
};

/** A request's detail that wasn't worked out here, without what's secret in it: one read back from the file. */
const cleanDetail = (
  { query, requestHeaders, responseHeaders, body, ...rest }: RequestDetail,
  url: string
): RequestDetail => ({
  ...(query && {
    query: redactQuery(url, Object.entries(query))
  }),
  requestHeaders: redactHeaders(Object.entries(requestHeaders)),
  ...(responseHeaders && {
    responseHeaders: redactHeaders(Object.entries(responseHeaders))
  }),
  ...(body !== undefined && bodyOf(body)),
  ...rest
});

/** An event without what's secret in it, whoever recorded it and whenever: every event the log keeps goes through here, on its way in and out of the file, so no part of the sandbox has to remember to. The same event when there's nothing to take out. */
const clean = (event: TerrariumEvent): TerrariumEvent => {
  switch (event.kind) {
    case "request": {
      const data = cleanData(event.data);
      const { detail } = event;

      return data === event.data && detail === undefined
        ? event
        : {
            ...event,
            data,
            ...(detail && { detail: cleanDetail(detail, data.url) })
          };
    }
    case "output": {
      const line = redactText(event.data.line);

      return line === event.data.line
        ? event
        : { ...event, data: { ...event.data, line } };
    }
    case "lifecycle": {
      const { message } = event.data;

      return message === undefined
        ? event
        : { ...event, data: { ...event.data, message: redactText(message) } };
    }
    case "plc": {
      const { error } = event.data;

      return error === undefined
        ? event
        : { ...event, data: { ...event.data, error: redactText(error) } };
    }
    // Terrarium's own words, DIDs and record keys, and a test's name.
    case "firehose":
    case "jetstream":
    case "mark": {
      return event;
    }
    default: {
      return event satisfies never;
    }
  }
};

/** The refusals known by the error they name alone. */
const NAMED: ReadonlySet<string | undefined> = new Set<ExpectedRefusal>([
  "use_dpop_nonce",
  "RecordNotFound",
  "HandleNotFound",
  "CursorTooOld"
]);

/** What a server calls a token it won't take, whether it has run out or is the wrong one: a PDS names one or the other, and OAuth has one name for both. */
const TOKEN_ERRORS: ReadonlySet<string | undefined> = new Set([
  "ExpiredToken",
  "InvalidToken",
  "invalid_token"
]);

/** Which of the protocol's own refusals an answer is, if it's one. What can't be told from a mistake isn't: a token refused before it ran out, or one whose claims can't be read to know. */
const expectedOf = (
  {
    status,
    url,
    to,
    time
  }: { status: number; url: URL; to: string; time: number },
  error: RequestData["error"],
  auth: Auth | undefined
): ExpectedRefusal | undefined => {
  // Jetstream's, the only thing in the sandbox that asks for a WebSocket.
  if (status === 426) {
    return "UpgradeRequired";
  }

  // Nobody has the handle, whether its domain's server says so or there's none there to ask.
  if (
    url.pathname === "/.well-known/atproto-did" &&
    (status === 404 || to === "none")
  ) {
    return "HandleNotFound";
  }

  if (status < 400 || status >= 500) {
    return undefined;
  }

  const name = error?.name;

  if (NAMED.has(name)) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- one of `NAMED`, which are.
    return name as ExpectedRefusal;
  }

  if (TOKEN_ERRORS.has(name)) {
    return auth?.token?.exp !== undefined && auth.token.exp * 1000 <= time
      ? "ExpiredToken"
      : undefined;
  }

  // As both PDSes and Bluesky's AppView can say it, in an `InvalidRequest`, which is also what they call a handle that isn't one.
  return url.pathname === "/xrpc/com.atproto.identity.resolveHandle" &&
    error?.message === "Unable to resolve handle"
    ? "HandleNotFound"
    : undefined;
};

/** Where a request went, as the router finds out: set by whatever answers it. */
export interface Trace {
  to: string;
  lookup?: RequestData["lookup"];
}

const XRPC = /^\/xrpc\/(?<nsid>[^/]+)$/u;

/** A request's event as `observe` makes it, before it's recorded: each optional field of `RequestData` and the event there, and `undefined` when it has nothing. */
interface RequestEvent {
  readonly kind: "request";
  readonly time: number;
  readonly from: string | undefined;
  readonly to: string;
  readonly failed: true | undefined;
  readonly expected: ExpectedRefusal | undefined;
  readonly data: {
    readonly [K in keyof RequestData]-?: RequestData[K] | undefined;
  };
}

/**
 * Send a request on, and record it: where it came from, where it went (`send` says, through `trace`), its status and how long the answer took, how it was authenticated, and why it was refused. Its body and the answer's are left for their own readers: a client assertion and a refusal's reason are read from copies, alongside them, and the event is recorded once both are in. Until it's answered, it's in flight.
 */
export const observe = async (
  log: Pick<EventLog, "record" | "recordLater" | "begin">,
  request: Request,
  from: string | undefined,
  send: (trace: Trace) => Promise<Response>
): Promise<Response> => {
  const time = Date.now();
  const started = performance.now();
  const trace: Trace = { to: "none" };
  const landed = log.begin(request, from, trace);
  // Only a form body is read before the request goes on, from a copy made now: everything else is worked out once it has been answered, off its way.
  const assertion = assertionOf(request);

  const event = (
    status: number | undefined,
    ms: number,
    answer: {
      error?: RequestData["error"];
      body?: string;
      otherFields?: number;
      headers?: Headers;
      lookup?: RequestData["lookup"];
      claims?: Claims | undefined;
    }
  ): NewEvent => {
    const url = new URL(request.url);
    const xrpc = XRPC.exec(url.pathname)?.groups?.["nsid"];
    const headerAuth = authOf(request.headers);
    const auth: Auth | undefined =
      answer.claims === undefined
        ? headerAuth
        : { ...headerAuth, assertion: answer.claims };
    const lookup = trace.lookup ?? answer.lookup;
    const { headers } = request;
    const expected =
      status === undefined
        ? undefined
        : expectedOf({ status, url, to: trace.to, time }, answer.error, auth);
    // Every field there, `undefined` where it has nothing, so every request's event has one shape. `JSON.stringify` leaves the `undefined`s out: the file and the control API's answers are as they were.
    const recorded: RequestEvent = {
      kind: "request",
      time,
      from,
      to: trace.to,
      failed:
        expected === undefined && (status === undefined || status >= 400)
          ? true
          : undefined,
      expected,
      data: {
        method: request.method,
        url: `${url.origin}${url.pathname}`,
        xrpc,
        status,
        ms: Math.round(ms * 10) / 10,
        auth,
        error: answer.error,
        lookup
      }
    };
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the same event, its optional fields there and `undefined` rather than left out.
    const made = recorded as unknown as NewEvent;

    lazyDetail.set(made, () => {
      const { headers: given, body, otherFields } = answer;

      return {
        ...(url.search !== "" && {
          query: redactQuery(url.pathname, url.searchParams)
        }),
        requestHeaders: redactHeaders(headers),
        ...(given && { responseHeaders: redactHeaders(given) }),
        ...(body !== undefined && { body }),
        ...(otherFields !== undefined && { otherFields })
      };
    });

    return made;
  };

  let response: Response;

  try {
    response = await send(trace);
  } catch (error) {
    const ms = performance.now() - started;

    landed();
    log.recordLater(
      (async (): Promise<NewEvent> =>
        event(undefined, ms, {
          claims: await assertion,
          error: {
            ...(error instanceof Error && { name: error.name }),
            // Before it's cut short, which could leave the start of a token that no longer looks like one.
            message: redactText(
              error instanceof Error ? error.message : String(error)
            ).slice(0, 500)
          }
        }))()
    );

    throw error;
  }

  const ms = performance.now() - started;
  const { status, headers } = response;
  const lookup =
    status < 400 && request.url.endsWith("/.well-known/atproto-did");
  // A copy, made before the response goes back to whoever reads it, and read alongside them.
  const copy =
    response.body !== null && (status >= 400 || lookup)
      ? response.clone()
      : undefined;

  if (copy === undefined && assertion === undefined) {
    landed(log.record(event(status, ms, { headers })).seq);

    return response;
  }

  const seq = log.recordLater(
    (async (): Promise<NewEvent> => {
      const claims = await assertion;

      if (copy === undefined) {
        return event(status, ms, { headers, claims });
      }

      if (lookup) {
        const did = (
          await readCapped(copy.body ?? new ReadableStream(), 300)
        ).trim();

        return event(status, ms, {
          headers,
          claims,
          lookup: {
            name: new URL(request.url).hostname,
            did: did === "" ? null : did
          }
        });
      }

      return event(status, ms, { headers, claims, ...(await refusalOf(copy)) });
    })()
  );

  landed(seq);

  return response;
};

const clock = (time: number): string =>
  new Date(time).toISOString().slice(11, 23);

/** A JWT time beside the sandbox's clock when the request arrived: `now+0.004s` is four milliseconds in its future. */
const fromNow = (seconds: number, time: number): string => {
  const delta = seconds * 1000 - time;

  return `now${delta < 0 ? "-" : "+"}${(Math.abs(delta) / 1000).toFixed(3)}s`;
};

const claimsText = (name: string, claims: Claims, time: number): string =>
  [
    name,
    ...(["iss", "sub", "aud", "lxm"] as const).flatMap((claim) =>
      claims[claim] === undefined ? [] : [`${claim}=${claims[claim]}`]
    ),
    ...(["iat", "exp"] as const).flatMap((claim) => {
      const value = claims[claim];

      return value === undefined ? [] : [`${claim}=${fromNow(value, time)}`];
    })
  ].join(" ");

const authText = (
  auth: Auth | undefined,
  time: number,
  full: boolean
): string => {
  if (auth === undefined) {
    return "";
  }

  if (!full) {
    return auth.scheme === undefined ? "" : ` [${auth.scheme}]`;
  }

  const parts = [
    ...(auth.scheme === undefined
      ? []
      : [claimsText(auth.scheme, auth.token ?? {}, time)]),
    ...(auth.dpop ? [claimsText("dpop", auth.dpop, time)] : []),
    ...(auth.assertion ? [claimsText("assertion", auth.assertion, time)] : []),
    ...(auth.cookie ? ["cookie"] : [])
  ];

  return parts.length > 0 ? ` [${parts.join("; ")}]` : "";
};

const oneLine = (text: string, cap = 300): string => {
  const flat = text.replaceAll(/\s*\r?\n\s*/gu, " ⏎ ");

  return flat.length > cap ? `${flat.slice(0, cap)}…` : flat;
};

const summaryOf = (event: TerrariumEvent): string => {
  switch (event.kind) {
    case "request": {
      const { method, url, status, ms, auth, error, lookup } = event.data;
      const failed = event.failed === true;

      return [
        `${method} ${url.replace(/^https?:\/\//u, "")}`,
        status === undefined ? "no answer" : String(status),
        `${String(ms)}ms`,
        ...(lookup ? [`${lookup.name} → ${lookup.did ?? "none"}`] : []),
        ...(error
          ? [oneLine([error.name, error.message].filter(Boolean).join(": "))]
          : [])
      ]
        .join(" ")
        .concat(authText(auth, event.time, failed));
    }
    case "lifecycle": {
      const { state, url, code, message } = event.data;

      return [
        state,
        ...(url === undefined ? [] : [url]),
        ...(code === undefined ? [] : [`code ${String(code)}`]),
        ...(message === undefined ? [] : [oneLine(message)])
      ].join(" ");
    }
    case "output": {
      return `${event.data.stream}: ${oneLine(event.data.line)}`;
    }
    case "plc": {
      const { did, op, error } = event.data;

      return [
        did,
        ...(op === undefined ? [] : [op]),
        error === undefined ? "accepted" : `refused: ${oneLine(error)}`
      ].join(" ");
    }
    case "firehose": {
      const { type, seq, did, ops, more, jetstream, reason } = event.data;

      return [
        type,
        ...(seq === undefined ? [] : [`seq=${String(seq)}`]),
        ...(did === undefined ? [] : [did]),
        ...(ops ?? []),
        ...(more === undefined ? [] : [`+${String(more)} more`]),
        jetstream,
        ...(reason === undefined ? [] : [`(${reason})`])
      ].join(" ");
    }
    case "jetstream": {
      const { action, did, released, filter, delivered } = event.data;

      return [
        action,
        ...(did === undefined ? [] : [did]),
        ...(released === undefined ? [] : [`released ${String(released)}`]),
        ...(filter === undefined ? [] : [JSON.stringify(filter)]),
        ...(delivered === undefined ? [] : [`delivered ${String(delivered)}`])
      ].join(" ");
    }
    case "mark": {
      return JSON.stringify(event.data.label);
    }
    default: {
      return event satisfies never;
    }
  }
};

/** An event as one line: `#seq time ! kind from→to what`, with `!` when it went wrong, and `~` in its place when it was refused as the protocol expects. A failed request's line says how it was authenticated, each JWT time beside the sandbox's clock. */
export const formatEvent = (event: TerrariumEvent): string => {
  const route =
    event.from === undefined && event.to === undefined
      ? ""
      : event.to === undefined
        ? ` ${event.from ?? ""}`
        : ` ${event.from ?? "?"}→${event.to}`;

  return `#${String(event.seq)} ${clock(event.time)}${event.failed ? " !" : event.expected ? " ~" : ""} ${event.kind}${route} ${summaryOf(event)}`;
};

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

/** The requests a summary found in flight, as a line saying how many, then one line each for the oldest: nothing when there are none. */
export const formatInFlight = ({
  waiting,
  answered,
  oldest
}: EventSummary["inFlight"]): string[] =>
  waiting + answered === 0
    ? []
    : [
        `in flight over ${String(IN_FLIGHT_MS / 1000)}s: ${[
          ...(answered > 0
            ? [`${String(answered)} answered but not delivered`]
            : []),
          ...(waiting > 0 ? [`${String(waiting)} waiting for an answer`] : [])
        ].join(", ")}:`,
        ...oldest.map(
          ({ seq, phase, ms, from, to, method, url }) =>
            `${seq === undefined ? "" : `#${String(seq)} `}${phase === "waiting" ? "waiting" : "answered, not delivered"} for ${seconds(ms)}: ${from ?? "?"}→${to} ${method} ${url.replace(/^https?:\/\//u, "")}`
        ),
        ...(waiting + answered > oldest.length
          ? [`…and ${String(waiting + answered - oldest.length)} more.`]
          : [])
      ];

/** The requests a summary found refused as the protocol expects, as a line counting each refusal: nothing when there are none. */
export const formatExpected = ({ expected }: EventSummary): string[] =>
  expected === undefined
    ? []
    : [
        `refused as the protocol expects: ${Object.entries(expected)
          .map(([name, count]) => `${String(count)} ${name}`)
          .join(", ")}`
      ];

/** A summary as a few lines: what it covers, the requests, those refused as the protocol expects, the marks, then each failure, and what's in flight now. */
export const formatSummary = (summary: EventSummary): string =>
  [
    summary.first === undefined
      ? "No events."
      : `#${String(summary.first)}–#${String(summary.last ?? summary.first)}: ${String(summary.events)} events (${Object.entries(
          summary.kinds
        )
          .map(([kind, count]) => `${String(count)} ${kind}`)
          .join(", ")})`,
    ...(summary.dropped === undefined
      ? []
      : [
          `dropped: the ${String(summary.dropped)} events before #${String(summary.first)} are no longer kept: the log keeps the last 10,000`
        ]),
    `requests: ${String(summary.requests.total)}, ${String(summary.requests.failed)} failed, ${String(summary.requests.network)} to the network, ${String(summary.requests.refused)} refused`,
    ...formatExpected(summary),
    ...(summary.marks.length > 0
      ? [
          `marks: ${summary.marks.map(({ seq, label }) => `#${String(seq)} ${JSON.stringify(label)}`).join(", ")}`
        ]
      : []),
    `failures: ${String(summary.failed)}${summary.failed > summary.failures.length ? `, the last ${String(summary.failures.length)}:` : ""}`,
    ...summary.failures.map(formatEvent),
    ...formatInFlight(summary.inFlight)
  ].join("\n");
