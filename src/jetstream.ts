import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync
} from "node:fs";
import * as CBOR from "@atcute/cbor";
import { fromUint8Array } from "@atcute/car";
import * as CID from "@atcute/cid";
import { isCidLink, type CidLink } from "@atcute/cid";
import * as v from "valibot";
import type { NewEvent } from "./events";
import { JETSTREAM_HOSTS } from "./hosts";
import { STOPPED, SUBSCRIBE_EVENTS, subscribeEvents } from "./jetstream-v2";
import { undoing } from "./lifetime";

/**
 * Jetstream: every PDS's firehose turned into JSON events, filtered by DID and collection, with a microsecond cursor to resume from. The same events and query parameters as Bluesky's Jetstream, so a client written against it works here unchanged: its `/subscribe`, and its v2 stream (`./jetstream-v2`).
 *
 * There's no relay in between: each PDS's `subscribeRepos` feeds it directly, and it decides which host speaks for an account as a relay does, so an account that moves is carried from its new host and not its old one. What else a relay can do to a client (fall behind, or stop carrying an account altogether) is something to switch on (`pause`, `ignore`), not something that happens by accident.
 */

export interface CommitEvent {
  readonly did: string;
  readonly time_us: number;
  readonly kind: "commit";
  readonly commit: {
    readonly rev: string;
    readonly operation: "create" | "update" | "delete";
    readonly collection: string;
    readonly rkey: string;
    readonly record?: unknown;
    readonly cid?: string;
  };
}

export interface IdentityEvent {
  readonly did: string;
  readonly time_us: number;
  readonly kind: "identity";
  readonly identity: {
    readonly did: string;
    readonly handle?: string | undefined;
    readonly seq: number;
    readonly time: string;
  };
}

export interface AccountEvent {
  readonly did: string;
  readonly time_us: number;
  readonly kind: "account";
  readonly account: {
    readonly did: string;
    readonly active: boolean;
    readonly status?: string | undefined;
    readonly seq: number;
    readonly time: string;
  };
}

export type JetstreamEvent = CommitEvent | IdentityEvent | AccountEvent;

/** What a subscriber asked for, as Jetstream's query string says it. */
export interface Filter {
  /** Only these accounts. Every account when empty. */
  readonly wantedDids: readonly string[];
  /** Only these collections, or NSID prefixes ending in `.*`. Every collection when empty; identity and account events always pass. */
  readonly wantedCollections: readonly string[];
  /** Replay from this `time_us`, then carry on live. Live only when left out. */
  readonly cursor?: number | undefined;
  /** Only these kinds of event (v2's `kinds`). Every kind when empty or left out. */
  readonly kinds?: readonly string[] | undefined;
  /** Replay from this seq, inclusive (v2's cursor), in place of `cursor`. */
  readonly seq?: number | undefined;
}

/** Where an account is, as its DID document says now: its PDS's host (`alice.terrarium.test`) and its handle. Nothing for a DID that can't be resolved here, whose events every host speaks for. */
export type Resolve = (did: string) =>
  | {
      readonly host?: string | undefined;
      readonly handle?: string | undefined;
    }
  | undefined;

/** How to stop a subscription, which the end of a `using` scope calls too. */
export type Subscription = (() => void) & Disposable;

export interface Jetstream extends Disposable {
  /**
   * One `subscribeRepos` frame from a PDS, or another host, named `from` in the event log, which is at `host` (`alice.terrarium.test`). Given a host and a `resolve`, an account's events are carried as a relay carries them (indigo's `cmd/relay`): `#commit` and `#account` only from the host on file for the account, or from one its DID document, read again, names as its PDS, which is then on file; the rest are rejected. `#identity` from any host, but with its handle only from the host on file and only when the DID document names that handle.
   */
  ingest(frame: Uint8Array, from?: string, host?: string): void;
  /** Events matching the filter, each with its seq: the replay first, then as they happen, until it's stopped or Jetstream closes, which calls `ended`. Refused once Jetstream has closed. */
  subscribe(
    filter: Filter,
    listener: (event: JetstreamEvent, seq: number) => void,
    ended?: () => void
  ): Subscription;
  /** Stop: end every subscription, telling each, and take no more. As the sandbox does when it's disposed, and the end of a `using` scope does. Closing again does nothing. */
  close(): void;
  /** Whether it has closed. */
  readonly closed: boolean;
  /** What it can replay: every event from seq `floor` up to `next` (the seq the next event gets), which is everything since `since` (unix microseconds). Before that, events were dropped, or happened before this Jetstream started: `since` is a minute before it first started (in its file, if it has one) until it drops one, as a client starting with it may ask from a little before then. */
  readonly history: {
    readonly floor: number;
    readonly next: number;
    readonly since: number;
  };
  /** The seq of the first event kept at or after a time in unix microseconds; `next` if there's none yet. */
  seqAt(time: number): number;
  /** Hold every event back from subscribers, as a relay that's fallen behind does. They're kept, and delivered on `resume`. */
  pause(): void;
  resume(): void;
  /** Stop carrying an account's events at all, as the relay did with `venue-pds.taproom.social` on 2026-10-25. Nothing it does is recorded until `heed`. */
  ignore(did: string): void;
  heed(did: string): void;
  readonly state: {
    readonly paused: boolean;
    readonly ignored: readonly string[];
  };
}

/** How many events to keep for replaying from a cursor. */
const RETAIN = 10_000;

/** How long before it started, in microseconds, a client can ask to replay from without being told it may have missed something. A client starting with a sandbox often asks for what happened a little before now, which is before a sandbox started moments ago; nothing can be missing then but the last events of a sandbox restarted within that minute without its file. A file keeps the time a minute before it was first started, through restarts, until it drops events: then nothing before the oldest it keeps is vouched for. Bluesky's Jetstream keeps far more than a minute, so it never says so of a time that recent. */
const STARTING = 60 * 1_000_000;

/** Jetstream's query string, as a filter. */
export const filterFrom = (url: URL): Filter => {
  const cursor = url.searchParams.get("cursor");

  return {
    wantedDids: url.searchParams.getAll("wantedDids"),
    wantedCollections: url.searchParams.getAll("wantedCollections"),
    ...(cursor !== null && { cursor: Number(cursor) })
  };
};

const matches = (filter: Filter, event: JetstreamEvent): boolean =>
  (filter.kinds === undefined ||
    filter.kinds.length === 0 ||
    filter.kinds.includes(event.kind)) &&
  (filter.wantedDids.length === 0 || filter.wantedDids.includes(event.did)) &&
  (event.kind !== "commit" ||
    filter.wantedCollections.length === 0 ||
    filter.wantedCollections.some((wanted) =>
      wanted.endsWith(".*")
        ? event.commit.collection.startsWith(wanted.slice(0, -1))
        : event.commit.collection === wanted
    ));

/** The frame types a PDS's firehose sends that Jetstream passes on, checked rather than trusted. */
const headerSchema = v.object({ t: v.optional(v.string()) });

const commitSchema = v.object({
  repo: v.string(),
  rev: v.string(),
  blocks: v.custom<CBOR.Bytes>(CBOR.isBytes),
  ops: v.array(
    v.object({
      action: v.picklist(["create", "update", "delete"]),
      path: v.string(),
      cid: v.nullish(v.custom<CidLink>(isCidLink))
    })
  )
});

const identitySchema = v.object({
  did: v.string(),
  handle: v.optional(v.string()),
  seq: v.number(),
  time: v.string()
});

const accountSchema = v.object({
  did: v.string(),
  active: v.boolean(),
  status: v.optional(v.string()),
  seq: v.number(),
  time: v.string()
});

/** A firehose frame: a header naming its type, then its body. */
const frameOf = (
  bytes: Uint8Array
):
  | { readonly type: string | undefined; readonly body: unknown }
  | undefined => {
  try {
    const [header, rest]: [unknown, Uint8Array] = CBOR.decodeFirst(bytes);
    const parsed = v.safeParse(headerSchema, header);

    return parsed.success
      ? { type: parsed.output.t, body: CBOR.decode(rest) }
      : undefined;
  } catch {
    return undefined;
  }
};

/** A CBOR value as JSON: links as `{ $link }`, bytes as `{ $bytes }`, which is how Jetstream writes records. */
const asJson = (value: unknown): unknown =>
  // oxlint-disable-next-line unicorn/prefer-structured-clone -- not a clone: the round trip runs the links' and bytes' `toJSON`, which structuredClone doesn't.
  JSON.parse(JSON.stringify(value));

/** An event as it's kept: numbered in the order it happened. */
interface Logged {
  readonly seq: number;
  readonly event: JetstreamEvent;
}

/** A kept event's line in Jetstream's file: its seq and the event, as it was sent. */
const loggedSchema = v.object({
  seq: v.number(),
  event: v.custom<JetstreamEvent>(
    (value) => typeof value === "object" && value !== null
  )
});

/** The file's first line: since when it has kept everything. */
const sinceSchema = v.object({ since: v.number() });

/** A line of the file, or nothing for one cut short when the sandbox was stopped mid-write. */
const lineOf = (line: string): unknown => {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
};

/** What `file` kept, its last `RETAIN` events, written back as only those, or a new file. */
const reopen = (file: string): { since: number; kept: Logged[] } => {
  const [first = "", ...rest] = existsSync(file)
    ? readFileSync(file, "utf8").split("\n").filter(Boolean)
    : [];
  const parsed = v.safeParse(sinceSchema, lineOf(first));
  const kept = parsed.success
    ? rest
        .slice(-RETAIN)
        .map((line) => v.safeParse(loggedSchema, lineOf(line)))
        .flatMap((each) => (each.success ? [each.output] : []))
    : [];
  const since = parsed.success
    ? rest.length > RETAIN
      ? (kept[0]?.event.time_us ?? parsed.output.since)
      : parsed.output.since
    : Date.now() * 1000 - STARTING;

  writeFileSync(
    file,
    [{ since }, ...kept].map((line) => `${JSON.stringify(line)}\n`).join("")
  );

  return { since, kept };
};

/** How many of a commit's operations the event log names. */
const OPS_SHOWN = 10;

/**
 * A Jetstream, kept in memory. With a `file`, everything it keeps is written there as it happens and read back when it starts again, as Bluesky's keeps its history through a restart of its own: a client resuming from a cursor, or reading from a while back, gets what happened before. With `record`, each frame a host sends and what became of it go in the sandbox's event log, as do its faults switching and its subscribers coming and going. With `resolve`, an account's events are carried only from the host that speaks for it, as a relay decides that (`ingest`).
 */
export const createJetstream = (
  file?: string,
  record?: (event: NewEvent) => void,
  resolve?: Resolve
): Jetstream => {
  const reopened = file === undefined ? undefined : reopen(file);
  const events: Logged[] = reopened?.kept ?? [];
  const subscribers = new Set<{
    filter: Filter;
    listener: (event: JetstreamEvent, seq: number) => void;
    /** Stop it, and tell it Jetstream has closed. */
    end: () => void;
  }>();
  let closed = false;
  const ignored = new Set<string>();
  /** Since when it has kept everything, until it drops an event. */
  const keptSince = reopened?.since ?? Date.now() * 1000 - STARTING;
  let paused = false;
  let held: Logged[] = [];
  let last = events.at(-1)?.event.time_us ?? 0;
  let next = (events.at(-1)?.seq ?? 0) + 1;
  let dropped = false;

  /** Microseconds since the epoch, never repeating and never going back: it's every subscriber's cursor. */
  const now = (): number => {
    last = Math.max(Date.now() * 1000, last + 1);

    return last;
  };

  const deliver = ({ seq, event }: Logged): void => {
    for (const { filter, listener } of subscribers) {
      if (matches(filter, event)) {
        listener(event, seq);
      }
    }
  };

  const publish = (event: JetstreamEvent): void => {
    const logged = { seq: next, event };

    next += 1;
    events.push(logged);

    if (file !== undefined) {
      // One at a time, in order, and on disk before anyone hears of it: the sandbox can be stopped at any moment.
      appendFileSync(file, `${JSON.stringify(logged)}\n`);
    }

    if (events.length > RETAIN) {
      events.splice(0, events.length - RETAIN);
      dropped = true;
    }

    if (paused) {
      held.push(logged);
    } else {
      deliver(logged);
    }
  };

  const close = (): void => {
    if (closed) {
      return;
    }

    closed = true;

    // Each is taken out of the set as it ends, which a set's iteration allows.
    for (const { end } of subscribers) {
      end();
    }
  };

  const commits = ({
    repo: did,
    rev,
    blocks: car,
    ops
  }: v.InferOutput<typeof commitSchema>): void => {
    const blocks = new Map<string, Uint8Array>();

    for (const entry of fromUint8Array(CBOR.fromBytes(car))) {
      blocks.set(CID.toString(entry.cid), entry.bytes);
    }

    for (const op of ops) {
      const [collection = "", rkey = ""] = op.path.split("/");
      const cid = op.cid?.$link;
      const block = cid === undefined ? undefined : blocks.get(cid);

      publish({
        did,
        time_us: now(),
        kind: "commit",
        commit: {
          rev,
          operation: op.action,
          collection,
          rkey,
          ...(op.action !== "delete" &&
            cid !== undefined &&
            block && { record: asJson(CBOR.decode(block)), cid })
        }
      });
    }
  };

  /** Each account's host, as a relay keeps it: the one it takes the account's events from. */
  const hostOf = new Map<string, string>();

  /**
   * Why `host` doesn't speak for `did`, or nothing when it does, as Bluesky's relay decides (indigo's `EnsureAccountHost`): the host on file does, without looking again; any other only if the DID document, read again, names it as the PDS, which puts that host on file. Every host speaks for a DID that can't be resolved here, and for every DID when there's no `resolve` or no host.
   */
  const notFrom = (
    did: string,
    host: string | undefined
  ): string | undefined => {
    if (!resolve || host === undefined || hostOf.get(did) === host) {
      return undefined;
    }

    const named = resolve(did);

    if (named === undefined) {
      return undefined;
    }

    if (named.host !== host) {
      return named.host === undefined
        ? `${did} has no DID document naming a PDS`
        : `${did}'s DID document names ${named.host}, not ${host}`;
    }

    hostOf.set(did, host);

    return undefined;
  };

  /** Whether an event about `did` from `host` is carried (`true`), ignored for a DID switched off (`false`), or rejected for coming from a host that doesn't speak for it (why). */
  const judge = (did: string, host: string | undefined): boolean | string =>
    !ignored.has(did) && (notFrom(did, host) ?? true);

  /** Tell the event log what a host's frame said, and what became of it: delivered, or held back while paused, when it's carried; and why, when it was rejected or carried without its handle. */
  const heard = (
    from: string | undefined,
    type: string,
    body: unknown,
    carried: boolean | "skipped" | "rejected",
    commit?: v.InferOutput<typeof commitSchema>,
    reason?: string
  ): void => {
    if (!record) {
      return;
    }

    const field = (name: string): unknown =>
      typeof body === "object" && body !== null
        ? Reflect.get(body, name)
        : undefined;
    const seq = field("seq");
    const did = field("did") ?? field("repo");
    const ops = commit?.ops.map(({ action, path }) => `${action} ${path}`);

    record({
      kind: "firehose",
      ...(from !== undefined && { from }),
      to: "jetstream",
      data: {
        type,
        ...(typeof seq === "number" && { seq }),
        ...(typeof did === "string" && { did }),
        ...(commit && { rev: commit.rev }),
        ...(ops && { ops: ops.slice(0, OPS_SHOWN) }),
        ...(ops && ops.length > OPS_SHOWN && { more: ops.length - OPS_SHOWN }),
        jetstream:
          carried === "skipped" || carried === "rejected"
            ? carried
            : carried
              ? paused
                ? "held"
                : "delivered"
              : "ignored",
        ...(reason !== undefined && { reason })
      }
    });
  };

  return {
    ingest(frame, from, host) {
      const decoded = frameOf(frame);
      const type = decoded?.type ?? "unreadable";

      if (decoded?.type === "#commit") {
        const commit = v.safeParse(commitSchema, decoded.body);

        if (!commit.success) {
          heard(from, type, decoded.body, "skipped");

          return;
        }

        const verdict = judge(commit.output.repo, host);

        heard(
          from,
          type,
          decoded.body,
          typeof verdict === "string" ? "rejected" : verdict,
          commit.output,
          typeof verdict === "string" ? verdict : undefined
        );

        if (verdict === true) {
          commits(commit.output);
        }
      } else if (decoded?.type === "#identity") {
        const identity = v.safeParse(identitySchema, decoded.body);

        if (!identity.success || ignored.has(identity.output.did)) {
          heard(from, type, decoded.body, identity.success ? false : "skipped");

          return;
        }

        // A relay passes on any host's `#identity`, with its handle only from the host that speaks for the account, and only when the DID document names that handle (indigo's `processIdentityEvent`).
        const { handle, ...rest } = identity.output;
        const elsewhere = notFrom(rest.did, host);
        const named = resolve?.(rest.did);
        const unnamed =
          handle === undefined ||
          named === undefined ||
          named.handle === handle.toLowerCase()
            ? undefined
            : `${rest.did}'s DID document doesn't name ${handle}`;
        const leftOut =
          handle === undefined ? undefined : (elsewhere ?? unnamed);

        heard(
          from,
          type,
          decoded.body,
          true,
          undefined,
          leftOut === undefined ? undefined : `handle left out: ${leftOut}`
        );
        publish({
          did: rest.did,
          time_us: now(),
          kind: "identity",
          identity: leftOut === undefined ? identity.output : rest
        });
      } else if (decoded?.type === "#account") {
        const account = v.safeParse(accountSchema, decoded.body);

        if (!account.success) {
          heard(from, type, decoded.body, "skipped");

          return;
        }

        const verdict = judge(account.output.did, host);

        heard(
          from,
          type,
          decoded.body,
          typeof verdict === "string" ? "rejected" : verdict,
          undefined,
          typeof verdict === "string" ? verdict : undefined
        );

        if (verdict === true) {
          publish({
            did: account.output.did,
            time_us: now(),
            kind: "account",
            account: account.output
          });
        }
      } else {
        heard(from, type, decoded?.body, "skipped");
      }
    },
    subscribe(filter, listener, ended) {
      if (closed) {
        throw new Error(`${STOPPED} It takes no more subscribers.`);
      }

      let delivered = 0;
      const subscriber = {
        filter,
        listener(event: JetstreamEvent, seq: number): void {
          delivered += 1;
          listener(event, seq);
        },
        end(): void {
          // oxlint-disable-next-line eslint/no-use-before-define -- how to stop is made from this subscriber, and Jetstream ends it only once it's subscribed.
          stop();
          ended?.();
        }
      };

      record?.({
        kind: "jetstream",
        from: "jetstream",
        data: { action: "subscribed", filter: { ...filter } }
      });

      const { seq: fromSeq, cursor: fromTime } = filter;

      if (fromSeq !== undefined || fromTime !== undefined) {
        for (const logged of events) {
          const { seq, event } = logged;

          if (
            (fromSeq === undefined
              ? event.time_us >= (fromTime ?? 0)
              : seq >= fromSeq) &&
            !held.includes(logged) &&
            matches(filter, event)
          ) {
            subscriber.listener(event, seq);
          }
        }
      }

      const stop = undoing(() => {
        if (subscribers.delete(subscriber)) {
          record?.({
            kind: "jetstream",
            from: "jetstream",
            data: { action: "unsubscribed", delivered }
          });
        }
      });

      subscribers.add(subscriber);

      return stop;
    },
    close,
    [Symbol.dispose]: close,
    get closed() {
      return closed;
    },
    pause() {
      paused = true;
      record?.({
        kind: "jetstream",
        from: "jetstream",
        data: { action: "paused" }
      });
    },
    resume() {
      paused = false;

      const release = held;

      held = [];
      record?.({
        kind: "jetstream",
        from: "jetstream",
        data: { action: "resumed", released: release.length }
      });

      for (const event of release) {
        deliver(event);
      }
    },
    ignore(did) {
      ignored.add(did);
      record?.({
        kind: "jetstream",
        from: "jetstream",
        data: { action: "ignored", did }
      });
    },
    heed(did) {
      ignored.delete(did);
      record?.({
        kind: "jetstream",
        from: "jetstream",
        data: { action: "heeded", did }
      });
    },
    get state() {
      return { paused, ignored: [...ignored] };
    },
    get history() {
      const [oldest] = events;

      return {
        floor: oldest?.seq ?? next,
        next,
        since: dropped && oldest ? oldest.event.time_us : keptSince
      };
    },
    seqAt(time) {
      return events.find(({ event }) => event.time_us >= time)?.seq ?? next;
    }
  };
};

/** Bluesky's Jetstream path, which Terrarium's `JetstreamEvent`s are the messages of. */
export const SUBSCRIBE = "/subscribe";

/** Every address a client subscribes at, on each of Bluesky's hosts and both streams, as one pattern: what Mock Service Worker's `ws.link` takes, since each link it makes listens on a channel it shares across the process and never lets go. */
export const JETSTREAM_SOCKETS = new RegExp(
  `^wss://(?:${[...JETSTREAM_HOSTS].join("|")})(?:${SUBSCRIBE}|${SUBSCRIBE_EVENTS})$`.replaceAll(
    ".",
    "\\."
  ),
  "u"
);

/** A client's end of a Jetstream socket, as each interceptor has it. */
export interface JetstreamClient {
  send(frame: string): void;
  close(code: number, reason: string): void;
}

/** What an interceptor tells Jetstream about the client. */
export interface JetstreamConnection {
  /** The client sent a frame. */
  receive(): void;
  /** The client went. */
  close(): void;
}

/**
 * A client opening a socket at `url`, answered in the protocol its path asks for: `/subscribe`, or v2's `/xrpc/network.bsky.jetstream.subscribeEvents`. Undefined for any other path, for the interceptor to refuse in its own way. Every interceptor goes through here, so they all speak both.
 */
export const accept = (
  jetstream: Jetstream,
  url: URL,
  client: JetstreamClient
): JetstreamConnection | undefined => {
  if (url.pathname !== SUBSCRIBE && url.pathname !== SUBSCRIBE_EVENTS) {
    return undefined;
  }

  // An interceptor can outlive the sandbox: a client that comes after it has gone is told at once, as a stopped server's are.
  if (jetstream.closed) {
    client.close(1001, STOPPED);

    return {
      receive() {
        // Already closed.
      },
      close() {
        // Nothing was subscribed.
      }
    };
  }

  if (url.pathname === SUBSCRIBE_EVENTS) {
    return subscribeEvents(jetstream, url, client);
  }

  const stop = jetstream.subscribe(
    filterFrom(url),
    (event) => {
      client.send(JSON.stringify(event));
    },
    () => {
      client.close(1001, STOPPED);
    }
  );

  return {
    receive() {
      // v1's options_update isn't emulated: what a client sends is ignored.
    },
    close: stop
  };
};
