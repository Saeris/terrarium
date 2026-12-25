import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import { once } from "./lifetime";
import {
  entrance,
  LATER,
  rewrite,
  type Admission,
  type Arrival,
  type Entering,
  type Entrance,
  type Faces,
  type Gate,
  type Inside,
  type Open
} from "./outside";
import type { Awaiting } from "./transport";

/**
 * Sharing the dev server with someone on another device, as a link to what's being worked on: the share has a set of outside addresses, such as tunnels', each reaching an entrance of its own (`entrance`), and in front of every one the same gate, which lets in only those the developer invited and, unless they say otherwise, admitted. Whoever gets in reaches the whole sandbox, every account in it, and through the dev server the project's source, so the gate stands in front of all of it.
 *
 * An invitation is a link to the share's app address, like a preview link passed among teammates: good for anyone, for as long as the share is open, since nobody gets in without the developer admitting them; or, where the developer lets everyone in without asking, good once and for ten minutes; either unless said otherwise. Redeeming it, with a name the viewer gives if they like, makes the browser a viewer, who knocks until the developer admits or denies them. An admitted viewer has a cookie at each of the share's addresses: each is a host of its own, which no cookie spans, so whenever the door sends the viewer from one address to another it hands them a pass, good once, for a minute, and only there, which the gate there exchanges for a cookie of its own before anything else sees it. Every secret is 32 random bytes, kept only as its digest, and compared in constant time.
 *
 * It's all in memory, in the dev server's process: a share ends with it.
 */

/** The path at a share's app address that an invitation links to, and where a viewer waits to be let in. Under `/@`, as the door's other paths are. */
const JOIN = "/@terrarium/join";

/** The gate's cookie. With `__Host-`, a browser keeps it only as set from the address it's for, over `https`, for every path there. */
const COOKIE = "__Host-terrarium";

/** The query parameter a pass is carried in, which nothing behind the gate ever sees. */
const PASS = "terrarium-pass";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/** How long a knock waits for the developer, before it's as if it never was. */
const KNOCK_LASTS = 10 * MINUTE;

/** The most viewers one invitation has waiting at once, whoever was denied counted until their knock would have lapsed: more than anyone would let in one by one, and few enough that a link passed around can't fill the terminal, or the memory, with knocks. Each invitation has its own, so whoever floods one keeps nobody out who was given another. */
const WAITING_MOST = 20;

/** The most viewers one invitation has at once, waiting and let in, where it lets in whoever holds it. */
const VIEWERS_MOST = 100;

/** The most addresses a share has: the app's, and one for each of the sandbox's hosts a sign-in goes to. Each is a tunnel, so a process and a request to whoever runs the tunnels. */
export const ADDRESSES_MOST = 10;

/** The most of them opened for one viewer: a sign-in goes to an account's PDS, or a group's host and its console, and one more is to spare. So it takes several viewers to fill them all, and one who goes on asking gives up their own. */
export const ADDRESSES_EACH = 4;

/** The most of them that are the share's own, opened before anyone is sent there (`ShareOptions.ahead`) and never given up: as many as leave room, beside the app's, for all that one viewer may have opened and one more, so nobody can hold every address there is for the other hosts by themselves. */
export const ADDRESSES_AHEAD = ADDRESSES_MOST - 1 - (ADDRESSES_EACH + 1);

/** How long an address is kept for whoever used it last: longer than anyone stays on a sign-in page without a request. */
const IDLE = 5 * MINUTE;

/** The most addresses opened for one viewer in that time, however many they've given up since: each is a process, and one who went round and round the sandbox's hosts would start one with every request. */
const OPENED_EACH = 2 * ADDRESSES_EACH;

/** How often one viewer's trouble getting an address is told of. */
const TOLD_EVERY = MINUTE;

/** How long a viewer's request waits for an address that's being set up, before they're given a page that waits instead: most are there by then or won't be for a good while, and Cloudflare's edge gives up on a request after about 100 seconds. */
const PATIENCE = 8 * SECOND;

/** How long an address may take to work before it's told of, and how often what it's waiting on is looked at after that. */
const SLOW = 20 * SECOND;

/** How long a pass is good for: as long as a browser takes to follow a redirect, with room to spare. */
const PASS_LASTS = MINUTE;

/** The longest a timer waits: any longer, and Node calls it at once. */
const LONGEST = 2 ** 31 - 1;

/** Where a share's time comes from. */
export interface Clock {
  now(): number;
  /** Have `then` called once `ms` have passed, unless what this returns is disposed of first. */
  after(ms: number, then: () => void): Disposable;
}

const realTime: Clock = {
  now: () => Date.now(),
  after(ms, then) {
    // A share's timers keep no process alive.
    const timer = setTimeout(then, ms).unref();

    return {
      [Symbol.dispose]: () => {
        clearTimeout(timer);
      }
    };
  }
};

/** A secret, and the digest it's kept as. */
interface Secret {
  readonly token: string;
  readonly digest: Buffer;
}

const digestOf = (token: string): Buffer =>
  createHash("sha256").update(token).digest();

const mint = (): Secret => {
  const token = randomBytes(32).toString("base64url");

  return { token, digest: digestOf(token) };
};

/** The one of `held` that `token` is the secret of. Every one is compared, each in constant time, so how long it takes says nothing of how near a guess came. */
const matching = <T extends { readonly digest: Buffer }>(
  held: Iterable<T>,
  token: string | undefined
): T | undefined => {
  if (token === undefined) {
    return undefined;
  }

  const digest = digestOf(token);
  let found: T | undefined;

  for (const each of held) {
    if (timingSafeEqual(each.digest, digest)) {
      found = each;
    }
  }

  return found;
};

export type ViewerState =
  | "knocking"
  | "admitted"
  | "denied"
  | "revoked"
  | "expired";

type ViewerStep = "admit" | "deny" | "revoke" | "expire";

/** Each step, as what it does to a viewer. */
const DONE: { readonly [Step in ViewerStep]: string } = {
  admit: "admitted",
  deny: "denied",
  revoke: "revoked",
  expire: "expired"
};

/** Where each step takes a viewer from each state, and nowhere else. Every state but `knocking` and `admitted` is an end, which lets go of all the viewer had. */
const VIEWER: {
  readonly [From in ViewerState]: {
    readonly [Step in ViewerStep]?: ViewerState;
  };
} = {
  knocking: {
    admit: "admitted",
    deny: "denied",
    revoke: "revoked",
    expire: "expired"
  },
  admitted: { revoke: "revoked", expire: "expired" },
  denied: {},
  revoked: {},
  expired: {}
};

export type ShareState = "idle" | "opening" | "open" | "closing" | "closed";

type ShareStep = "open" | "opened" | "close" | "closed";

/** Where each step takes a share from each state, and nowhere else. */
const SHARE: {
  readonly [From in ShareState]: { readonly [Step in ShareStep]?: ShareState };
} = {
  idle: { open: "opening", close: "closed" },
  opening: { opened: "open", close: "closing" },
  open: { close: "closing" },
  closing: { closed: "closed" },
  closed: {}
};

/** Who a viewer is, as far as the share knows: anonymous, or the name they typed, which nothing checks. Room is left for an identity something does check, such as an atproto account. */
export type Identity =
  | { readonly kind: "anonymous" }
  | { readonly kind: "named"; readonly name: string };

/** Someone who redeemed an invitation, as the developer sees them. */
export interface Viewer {
  /** What they're named by, to the developer and to anything built on the share: random, so no two are the same, in this share or another, and not a secret. */
  readonly id: string;
  readonly state: ViewerState;
  readonly identity: Identity;
  /** What their browser said it is. */
  readonly userAgent: string | undefined;
  /** The address the tunnel says their request came from, in `cf-connecting-ip`, as Cloudflare's does: nothing but the tunnel vouches for it. */
  readonly from: string | undefined;
  /** When they redeemed their invitation, and when their knock goes unanswered or, once they're let in, their time is up, in milliseconds since the epoch. */
  readonly since: number;
  readonly expires: number;
}

/** A viewer as the share holds them. */
interface Held {
  readonly id: string;
  state: ViewerState;
  readonly identity: Identity;
  readonly userAgent: string | undefined;
  readonly from: string | undefined;
  /** The invitation they came by. */
  readonly invited: Invited;
  readonly since: number;
  expires: number;
  /** What they have open, WebSockets and responses on their way, closed when they're let in no longer. */
  readonly open: Set<Open>;
  /** The hosts whose addresses are kept for them, each with when they last used it, the latest last: as many as they may have opened, whether they opened these or someone else did, so nobody holds more than their share by looking in on the rest. */
  readonly keeps: Map<string, number>;
  /** When each address opened for them lately was. */
  opened: number[];
  /** When their trouble getting an address was last told of. */
  told?: number;
  /** Their expiry, once it's set. */
  timer?: Disposable;
}

/** An address that isn't there yet, by the host it's for, and what it's waiting on. */
export interface Pending {
  readonly host: string;
  readonly awaiting: Awaiting;
}

/** One of the hosts named by `ahead` that couldn't be given an address, and why. */
export interface Unprepared {
  readonly host: string;
  readonly error: unknown;
}

/**
 * What a share tells of itself as it happens: its opening, with the app's address, its closing, and every viewer's every step; and what goes wrong with its addresses, or only slowly:
 *
 * - `slow`: the app's address has taken a while, and what it's waiting on, told once of each step it's found on.
 * - `preparing`: so have some of those opened ahead, told once of all of them together, and only once the app's works, since until then they keep nobody waiting.
 * - `unprepared`: some of those couldn't be opened, so each is opened when a viewer is sent there instead, told once, and only once the app's works, since what stops them all stops that too.
 * - `delayed`: a viewer is kept waiting for a host's address, and what that's waiting on, told once of each step it's found on.
 * - `unreachable`: a host couldn't be given an address when a viewer was sent there.
 */
export type ShareEvent =
  | { readonly type: "opened"; readonly app: string }
  | { readonly type: "closed" }
  | { readonly type: "slow"; readonly awaiting: Awaiting }
  | { readonly type: "preparing"; readonly pending: readonly Pending[] }
  | { readonly type: "unprepared"; readonly failed: readonly Unprepared[] }
  | {
      readonly type: "unreachable";
      readonly host: string;
      readonly error: unknown;
    }
  | {
      readonly type: "delayed";
      readonly host: string;
      readonly awaiting: Awaiting;
      readonly viewer: Viewer;
    }
  | { readonly type: ViewerState; readonly viewer: Viewer };

/** What a share gives whoever finds it addresses. */
export interface Opening {
  /** Open the entrance for `host`, one of the sandbox's, or for the app when it's undefined: where an address given to it has to lead, and nowhere else. It's the share's, which closes it, but one whose address never came can be disposed of sooner. */
  readonly listen: (host: string | undefined) => Promise<Entrance>;
  /** Aborted when the share closes, whatever is still being opened. */
  readonly signal: AbortSignal;
  /** Told each step the address for `host`, or the app's when it's undefined, goes on to while it's being set up: `connecting` until it's told otherwise. */
  readonly waiting: (host: string | undefined, what: Awaiting) => void;
}

/** What gives a share its addresses, from before there are any: `Faces`, but that the app's address is there only once it works. Any other host's can be asked for meanwhile. */
export interface Giver extends Omit<Faces, "app">, AsyncDisposable {
  readonly app: string | Promise<string>;
}

export interface ShareOptions {
  /** The dev server the share leads into, while there is one. */
  readonly inside: () => Inside | undefined;
  /** The share's addresses, each given to an entrance: asked for when it opens, and let go of when it closes. */
  readonly faces: (opening: Opening) => Promise<Giver>;
  /** The hosts of the sandbox's that viewers are likely to be sent to, such as its accounts' PDSes, the likeliest first: each is given an address before anyone is, as many as there's room for (`ADDRESSES_AHEAD`). Read when the share opens, and when it's told to `prepare`. */
  readonly ahead?: () => readonly string[];
  /** Whether a viewer who redeems an invitation waits for the developer to admit them, as they do unless this is false. */
  readonly approval?: boolean;
  /** How long a viewer is let in for, in milliseconds: 8 hours unless said. */
  readonly sessionExpiresIn?: number;
  readonly clock?: Clock;
  /** Told whatever the share tells of itself. */
  readonly on?: (event: ShareEvent) => void;
}

export interface InviteOptions {
  /** How long the invitation can be redeemed for, in milliseconds: while the share is open (`Infinity`) unless said, or 10 minutes where viewers aren't asked to wait for approval. */
  readonly expiresIn?: number;
  /** How many times: any number (`Infinity`) unless said, or once where viewers aren't asked to wait for approval. */
  readonly uses?: number;
}

export interface Invitation {
  /** The link to give whoever is invited. */
  readonly url: string;
  /** When it can be redeemed no longer, in milliseconds since the epoch: `Infinity` for as long as the share is open. */
  readonly expires: number;
  /** How many times it can be redeemed: `Infinity` for any number. */
  readonly uses: number;
  /** Make it redeemable no longer, and turn away whoever came by it and is still waiting. Whoever was let in stays. */
  revoke(): void;
}

export interface Share extends AsyncDisposable {
  readonly state: ShareState;
  /** Get the share's addresses, and let in at them whoever the gate does. */
  open(): Promise<void>;
  /** Let every viewer go, closing whatever they have open, close the entrances, and let go of the share's addresses. */
  close(): Promise<void>;
  /** Begin giving an address to each host `ahead` names that has none, where there's room: once it names others, since those it named at first are begun as the share opens. */
  prepare(): void;
  invite(options?: InviteOptions): Invitation;
  /** Every invitation that can still be redeemed. */
  invitations(): Invitation[];
  /** Everyone knocking or let in, in the order they came. */
  viewers(): Viewer[];
  admit(id: string): void;
  deny(id: string): void;
  revoke(id: string): void;
}

/** A viewer's cookie at one of the share's addresses. */
interface Key {
  readonly digest: Buffer;
  readonly viewer: Held;
  readonly address: string;
}

/** A pass to one of the share's addresses. */
interface Pass extends Key {
  readonly expires: number;
}

interface Invited {
  readonly digest: Buffer;
  readonly expires: number;
  uses: number;
  /** Whoever was denied that came by it: the cookie their browser still has, and when their knock would have lapsed. */
  readonly denied: Set<{ readonly digest: Buffer; readonly lapses: number }>;
  readonly invitation: Invitation;
}

/** An address one of the sandbox's other hosts has: the viewer it was opened for, or none for one of the share's own, opened ahead of anyone, and when anyone last used it. */
interface Lent {
  readonly viewer: Held | undefined;
  used: number;
  /** Settled once it's open, which may take minutes, or never will be. */
  opened: Promise<string | undefined>;
  /** What it's waiting on, until it's open. */
  awaiting: Awaiting;
  /** Each step it's been told of that a viewer is kept waiting on. */
  readonly told: Set<Awaiting>;
}

const REFUSED: Admission = { to: "refuse" };

/** Said of every response of the gate's own: never kept, and never let tell the next page where the browser was, which held a secret. */
const PRIVATE = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer"
} as const;

/** What the gate's own pages may do: post a form to themselves, and nothing else, framed by nobody. */
const PAGE_POLICY =
  "default-src 'none'; form-action 'self'; frame-ancestors 'none'";

const page = (title: string, body: string, head = ""): string =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">${head}<title>${title}</title></head><body>${body}</body></html>`;

/** The most characters a viewer's name keeps. */
const NAME_MOST = 40;

/** The most characters kept of what a viewer's browser says it is: an ordinary browser's is about this long. */
const BROWSER_MOST = 120;

/** The most a redeeming form may be, in bytes: a name, and room to spare. */
const FORM_MOST = 4096;

/** What an invitation's link shows: a name to give, if they like, and a button that redeems it. Not redeemed by opening the link, which a chat app's link preview does before anyone has clicked it. */
const INVITED = page(
  "Invited",
  `<p>You've been invited to see a development server.</p><form method="post"><p><label>Your name, if you'd like to give one: <input name="name" maxlength="${String(NAME_MOST)}" autocomplete="nickname"></label></p><button>Ask to join</button></form>`
);

/** What's left of text someone else wrote once anything that isn't text to read is taken out, which a terminal or a page could be tricked by (control and formatting characters, such as an escape or a right-to-left override), cut to `most` characters as a reader counts them, and to four times as many code units, however many marks are piled on one. */
const readable = (written: string, most: number): string => {
  const cleaned = written
    // No more than could be kept of it, before it's gone through a character at a time.
    .slice(0, most * 16)
    .replaceAll(/\s+/gu, " ")
    .replaceAll(/[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Zl}\p{Zp}]/gu, "")
    .trim();
  let kept = "";

  for (const { segment } of [...new Intl.Segmenter().segment(cleaned)].slice(
    0,
    most
  )) {
    if (kept.length + segment.length > most * 4) {
      break;
    }

    kept += segment;
  }

  return kept.trim();
};

/** Who a viewer is, from the name they typed, once it's readable. Nothing at all is anonymous. */
export const identityOf = (typed: string | null | undefined): Identity => {
  const name = readable(typed ?? "", NAME_MOST);

  return name === "" ? { kind: "anonymous" } : { kind: "named", name };
};

/** A redeeming request's form, if it's one: urlencoded, or nothing at all, and no bigger than `FORM_MOST`. */
const formOf = async (
  request: IncomingMessage
): Promise<URLSearchParams | undefined> => {
  const type = request.headers["content-type"]?.split(";")[0]?.trim();
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));

    size += bytes.length;

    if (size > FORM_MOST) {
      return undefined;
    }

    chunks.push(bytes);
  }

  return size === 0 || type === "application/x-www-form-urlencoded"
    ? new URLSearchParams(Buffer.concat(chunks).toString("utf8"))
    : undefined;
};

/** What redeeming shows while as many are waiting as may. */
const FULL = page(
  "Try again in a while",
  "<p>Too many people are waiting to be let in. Try the link again in a while.</p>"
);

/** Where a viewer waits to be let in: it asks again by itself. */
const WAITING = page(
  "Waiting to be let in",
  "<p>Waiting to be let in. This page checks again by itself.</p>",
  `<meta http-equiv="refresh" content="2">`
);

const answer =
  (status: number, headers: Record<string, string>, body?: string) =>
  (response: ServerResponse): void => {
    response.writeHead(status, { ...PRIVATE, ...headers }).end(body);
  };

const decoded = (part: string): string => {
  try {
    return decodeURIComponent(part.replaceAll("+", " "));
  } catch {
    return part;
  }
};

/** The values a query parameter has in `target`, a request's path and query, and `target` without it, the rest of the query as it was written. */
const takeOut = (
  target: string,
  name: string
): { value: string | undefined; rest: string } => {
  const at = target.indexOf("?");

  if (at === -1) {
    return { value: undefined, rest: target };
  }

  let value: string | undefined;
  const kept = target
    .slice(at + 1)
    .split("&")
    .filter((part) => {
      const [key = "", ...said] = part.split("=");

      if (decoded(key) !== name) {
        return true;
      }

      value ??= decoded(said.join("="));

      return false;
    });

  return {
    value,
    rest: `${target.slice(0, at)}${kept.length === 0 ? "" : `?${kept.join("&")}`}`
  };
};

/** The gate's cookie among a request's. */
const cookieOf = (request: IncomingMessage): string | undefined => {
  for (const pair of (request.headers.cookie ?? "").split(";")) {
    const [name = "", ...value] = pair.trim().split("=");

    if (name === COOKIE) {
      return value.join("=");
    }
  }

  return undefined;
};

/** Take the gate's cookie out of a request it lets in, leaving the app's own. */
const strip = (request: IncomingMessage): void => {
  rewrite(request, (name, value) => {
    if (name !== "cookie") {
      return value;
    }

    const kept = value
      .split(";")
      .map((pair) => pair.trim())
      .filter((pair) => pair !== "" && pair.split("=")[0] !== COOKIE);

    return kept.length === 0 ? undefined : kept.join("; ");
  });
};

/** `value`, if it's more than nothing and no more than `most`: `Infinity` where that's the most. */
const positive = (value: number, what: string, most = Infinity): number => {
  if (Number.isNaN(value) || value <= 0 || value > most) {
    throw new RangeError(
      `terrarium: ${what} must be a positive number${most === Infinity ? "" : ` no more than ${String(most)}`}, not ${String(value)}.`
    );
  }

  return value;
};

export const share = ({
  inside,
  faces: given,
  ahead = () => [],
  approval = true,
  sessionExpiresIn = 8 * HOUR,
  clock = realTime,
  on
}: ShareOptions): Share => {
  positive(sessionExpiresIn, "sessionExpiresIn", LONGEST);

  let state: ShareState = "idle";
  /** What gives the share its addresses, from when it's opening; and its faces, once the app's address works. */
  let giver: Giver | undefined;
  let faces: Faces | undefined;
  let opening: Promise<void> | undefined;
  const entrances = new Set<Entrance>();
  /** Entrances being opened, which count as much as those that are. */
  let starting = 0;
  const closing = new AbortController();
  /** Everyone knocking or let in: whoever isn't any more is gone from here. */
  const viewers = new Map<string, Held>();
  const invitations = new Set<Invited>();
  const keys = new Set<Key>();
  /** The addresses given to the sandbox's other hosts, by host. */
  const addresses = new Map<string, Lent>();
  /** What the app's address is waiting on. */
  let awaiting: Awaiting = "connecting";
  /** Those opened ahead that failed and haven't been told of. */
  const failed: Unprepared[] = [];
  const passes = new Set<Pass>();

  const turn = (step: ShareStep): void => {
    const next = SHARE[state][step];

    if (next === undefined) {
      throw new Error(`terrarium: a share that's ${state} can't ${step}.`);
    }

    state = next;
  };

  const view = ({
    id,
    state: is,
    identity,
    userAgent,
    from,
    since,
    expires
  }: Held): Viewer => ({
    id,
    state: is,
    identity,
    userAgent,
    from,
    since,
    expires
  });

  /** Have `viewer` expire once `ms` have passed. */
  const lasting = (viewer: Held, ms: number): void => {
    viewer.expires = clock.now() + ms;
    viewer.timer = clock.after(ms, () => {
      if (viewer.state === "knocking" || viewer.state === "admitted") {
        // oxlint-disable-next-line eslint/no-use-before-define -- once its time is up, by which time it's defined: each has a use for the other.
        move(viewer, "expire");
      }
    });
  };

  const move = (viewer: Held, step: ViewerStep): void => {
    const next = VIEWER[viewer.state][step];

    if (next === undefined) {
      throw new Error(
        `terrarium: viewer ${viewer.id} is ${viewer.state}, so can't be ${DONE[step]}.`
      );
    }

    viewer.state = next;
    viewer.timer?.[Symbol.dispose]();

    if (next === "admitted") {
      lasting(viewer, sessionExpiresIn);
    } else {
      viewers.delete(viewer.id);

      for (const each of viewer.open) {
        each.destroy();
      }

      viewer.open.clear();

      for (const key of keys) {
        if (key.viewer === viewer) {
          keys.delete(key);

          // As far as a denial can stick: to this browser, by the cookie it knocked with. One that throws that away is a stranger again.
          if (next === "denied") {
            viewer.invited.denied.add({
              digest: key.digest,
              lapses: viewer.since + KNOCK_LASTS
            });
          }
        }
      }

      for (const pass of passes) {
        if (pass.viewer === viewer) {
          passes.delete(pass);
        }
      }
    }

    on?.({ type: next, viewer: view(viewer) });
  };

  /** A viewer's state as it is now: one whose time is up is expired, whether or not their timer has gone off. */
  const standing = (viewer: Held): ViewerState => {
    if (
      (viewer.state === "knocking" || viewer.state === "admitted") &&
      clock.now() >= viewer.expires
    ) {
      move(viewer, "expire");
    }

    return viewer.state;
  };

  /** A cookie for `viewer` at `address`, in place of any they had there. */
  const keyFor = (viewer: Held, address: string): string => {
    for (const key of keys) {
      if (key.viewer === viewer && key.address === address) {
        keys.delete(key);
      }
    }

    const { token, digest } = mint();
    // A cookie given to someone knocking is the one they're let in with, so it lasts as long as that would.
    const lasts =
      viewer.expires -
      clock.now() +
      (viewer.state === "knocking" ? sessionExpiresIn : 0);

    keys.add({ digest, viewer, address });

    return `${COOKIE}=${token}; Path=/; Max-Age=${String(Math.max(0, Math.ceil(lasts / SECOND)))}; Secure; HttpOnly; SameSite=Lax`;
  };

  /** The viewer whose cookie at `address` a request carries, if it does. */
  const keyOf = (
    request: IncomingMessage,
    address: string
  ): Key | undefined => {
    const key = matching(keys, cookieOf(request));

    return key?.address === address ? key : undefined;
  };

  /** Note that `viewer` uses the address `host` has, or is on their way to it. One of the share's own is kept for everyone, so it's none of the few kept for them. */
  const use = (viewer: Held, host: string): void => {
    const lent = addresses.get(host);

    if (lent?.viewer === undefined) {
      return;
    }

    lent.used = clock.now();
    viewer.keeps.delete(host);
    viewer.keeps.set(host, lent.used);

    for (const [oldest] of viewer.keeps) {
      if (viewer.keeps.size > ADDRESSES_EACH) {
        viewer.keeps.delete(oldest);
      }
    }
  };

  /** Whether the address `host` has is kept for anyone but `viewer`. Whoever is let in no longer keeps nothing. */
  const isKept = (host: string, viewer: Held): boolean =>
    [...viewers.values()].some(
      (each) =>
        each !== viewer &&
        clock.now() - (each.keeps.get(host) ?? -Infinity) < IDLE
    );

  /** Give `host` an address for `viewer` to be sent to, giving up one that isn't kept for anyone else where there are too many: one of their own where they've had their share, and otherwise anyone's. One that's being given already is waited for by whoever else asks, and counts once, for whoever asked first. One of the share's own is never given up, and counts for nobody: if it fails while someone waits for it, it's opened for them. */
  const give = async (
    viewer: Held,
    host: string
  ): Promise<string | undefined> => {
    const now = clock.now();

    if (faces === undefined) {
      return undefined;
    }

    const giving = addresses.get(host);

    if (giving === undefined) {
      const theirs = [...addresses].filter(
        ([, lent]) => lent.viewer === viewer
      );
      const crowded = addresses.size >= ADDRESSES_MOST - 1;

      viewer.opened = viewer.opened.filter((at) => now - at < IDLE);

      if (viewer.opened.length >= OPENED_EACH) {
        throw new Error(
          `terrarium: viewer ${viewer.id} has had ${String(OPENED_EACH)} addresses opened in ${String(IDLE / MINUTE)} minutes, which is as many as anyone may.`
        );
      }

      let spare: [string, Lent] | undefined;

      if (theirs.length >= ADDRESSES_EACH || crowded) {
        [spare] = (theirs.length >= ADDRESSES_EACH ? theirs : [...addresses])
          .filter(
            ([each, lent]) => lent.viewer !== undefined && !isKept(each, viewer)
          )
          .toSorted(([, one], [, other]) => one.used - other.used);

        if (spare === undefined) {
          throw new Error(
            `terrarium: a share has ${String(ADDRESSES_MOST)} addresses at most, and those there are are in use.`
          );
        }

        addresses.delete(spare[0]);
        viewer.keeps.delete(spare[0]);
      }

      // Counted from here on, before anything is waited for.
      const lent: Lent = {
        viewer,
        used: now,
        opened: Promise.resolve(undefined),
        awaiting: "connecting",
        told: new Set()
      };
      const open = async (): Promise<string | undefined> => {
        if (spare !== undefined) {
          const [gone, { opened }] = spare;

          // At once, so one given up while it was still opening isn't waited for, and then until it's settled: it may have been waiting on another in turn.
          await faces?.close(gone);
          await opened.catch(() => undefined);
        }

        // Given up in turn, meanwhile.
        return addresses.get(host) === lent ? faces?.open(host) : undefined;
      };
      viewer.opened.push(now);
      addresses.set(host, lent);
      use(viewer, host);

      const waiting = open();

      lent.opened = waiting;

      let origin: string | undefined;

      try {
        origin = await waiting;

        return origin;
      } finally {
        // Asked for afresh the next time it's needed.
        if (origin === undefined && addresses.get(host) === lent) {
          addresses.delete(host);
        }
      }
    }

    use(viewer, host);

    if (giving.viewer !== undefined) {
      return giving.opened;
    }

    try {
      return await giving.opened;
    } catch {
      // Told of already, and gone from `addresses`: whoever waited for it first has it opened for them, once, and the rest wait for that.
      return give(viewer, host);
    }
  };

  /** Tell of those opened ahead that failed, once the app's address works. */
  const tellFailed = (): void => {
    if (state === "open" && failed.length > 0) {
      on?.({ type: "unprepared", failed: failed.splice(0) });
    }
  };

  /** Give `host` an address of the share's own. If that fails it has none, as before, and is given one when a viewer is sent there. */
  const lay = (from: Giver, host: string): Lent => {
    const lent: Lent = {
      viewer: undefined,
      used: clock.now(),
      opened: Promise.resolve(undefined),
      awaiting: "connecting",
      told: new Set()
    };

    addresses.set(host, lent);
    lent.opened = (async (): Promise<string | undefined> => {
      let origin: string | undefined;

      try {
        origin = await from.open(host);

        return origin;
      } catch (error) {
        failed.push({ host, error });
        throw error;
      } finally {
        // Before anyone waiting for it hears.
        if (origin === undefined && addresses.get(host) === lent) {
          addresses.delete(host);
        }

        tellFailed();
      }
    })();
    // There may be nobody waiting for it.
    void Promise.allSettled([lent.opened]);

    return lent;
  };

  /** Tell of those of `laid` that still aren't there a while after the share is open. */
  const mention = async (
    from: Giver,
    laid: ReadonlyMap<string, Lent>
  ): Promise<void> => {
    try {
      await opening;
    } catch {
      return;
    }

    clock.after(SLOW, () => {
      const pending = [...laid]
        .filter(
          ([host, lent]) =>
            addresses.get(host) === lent && from.origin(host) === undefined
        )
        .map(([host, lent]) => ({ host, awaiting: lent.awaiting }));

      if (state === "open" && pending.length > 0) {
        on?.({ type: "preparing", pending });
      }
    });
  };

  const prepare = (): void => {
    // One that has yet to be given what gives it addresses does this once it has.
    if (giver === undefined || (state !== "opening" && state !== "open")) {
      return;
    }

    const laid = new Map<string, Lent>();
    let own = [...addresses.values()].filter(
      (lent) => lent.viewer === undefined
    ).length;

    for (const host of ahead()) {
      // Nobody's address is given up for one: what there's no room for is opened when it's needed.
      if (own >= ADDRESSES_AHEAD || addresses.size >= ADDRESSES_MOST - 1) {
        break;
      }

      if (!addresses.has(host)) {
        laid.set(host, lay(giver, host));
        own += 1;
      }
    }

    if (laid.size > 0) {
      void mention(giver, laid);
    }
  };

  /** Open those there are to open ahead while the app's address is waited for, but only once the app has a tunnel, a few seconds in: whoever gives the tunnels may refuse several asked for at once, and without the app's there's no share. */
  const prepareAfter = async (tunnel: Promise<unknown>): Promise<void> => {
    try {
      await tunnel;
    } catch {
      // The share is closing, for want of the app's address.
      return;
    }

    prepare();
  };

  /** Look every so often at what the app's address is waiting on, until what this returns is disposed of, and tell of each step it's found on once. */
  const watch = (): Disposable => {
    const told = new Set<Awaiting>();
    let timer: Disposable;
    const look = (): void => {
      if (!told.has(awaiting)) {
        told.add(awaiting);
        on?.({ type: "slow", awaiting });
      }

      timer = clock.after(SLOW, look);
    };

    timer = clock.after(SLOW, look);

    return {
      [Symbol.dispose]: () => {
        timer[Symbol.dispose]();
      }
    };
  };

  const entering = (viewer: Held): Entering => ({
    to: "enter",
    async open(host) {
      const giving = async (): Promise<string | undefined> => {
        try {
          return await give(viewer, host);
        } catch (error) {
          // Not each time: anyone let in can ask as often as they like.
          if (clock.now() - (viewer.told ?? -Infinity) >= TOLD_EVERY) {
            viewer.told = clock.now();
            on?.({ type: "unreachable", host, error });
          }

          throw error;
        }
      };
      const late = Promise.withResolvers<typeof LATER>();
      const patience = clock.after(PATIENCE, () => {
        late.resolve(LATER);
      });

      try {
        const origin = await Promise.race([giving(), late.promise]);
        const lent = addresses.get(host);

        if (origin === LATER && lent?.told.has(lent.awaiting) === false) {
          lent.told.add(lent.awaiting);
          on?.({
            type: "delayed",
            host,
            awaiting: lent.awaiting,
            viewer: view(viewer)
          });
        }

        return origin;
      } finally {
        patience[Symbol.dispose]();
      }
    },
    cross(url) {
      const now = clock.now();
      const { token, digest } = mint();
      const carried = new URL(url);

      for (const pass of passes) {
        if (now >= pass.expires) {
          passes.delete(pass);
        }
      }

      passes.add({
        digest,
        viewer,
        address: carried.host,
        expires: now + PASS_LASTS
      });

      // On their way there, so it's kept for them from here, not only once they arrive.
      const host = faces?.host(carried.host);

      if (host !== undefined) {
        use(viewer, host);
      }

      carried.search = `${carried.search === "" ? "?" : `${carried.search}&`}${PASS}=${token}`;

      return carried.href;
    },
    hold(open) {
      if (viewer.state !== "admitted") {
        open.destroy();

        return;
      }

      viewer.open.add(open);
      open.once("close", () => {
        viewer.open.delete(open);
      });
    }
  });

  /** Exchange a pass for a cookie at `address`, and send the browser on to where it was going without it. A pass is spent once it's seen, wherever it was presented. */
  const exchange = (
    token: string,
    address: string,
    rest: string
  ): Admission => {
    const pass = matching(passes, token);

    if (pass === undefined) {
      return REFUSED;
    }

    passes.delete(pass);

    if (
      pass.address !== address ||
      clock.now() >= pass.expires ||
      standing(pass.viewer) !== "admitted"
    ) {
      return REFUSED;
    }

    return {
      to: "answer",
      // The same request again, as it was, without the pass.
      answer: answer(307, {
        location: rest,
        "set-cookie": keyFor(pass.viewer, address)
      })
    };
  };

  /** A viewer, from a request that redeemed an invitation. */
  const arrive = (
    request: IncomingMessage,
    identity: Identity,
    invited: Invited
  ): Held => {
    const from = request.headers["cf-connecting-ip"]?.toString() ?? "";
    const viewer: Held = {
      id: randomBytes(5).toString("hex"),
      state: approval ? "knocking" : "admitted",
      identity,
      // As much written by whoever is asking as their name is.
      userAgent:
        readable(request.headers["user-agent"] ?? "", BROWSER_MOST) ||
        undefined,
      from: isIP(from) === 0 ? undefined : from,
      invited,
      since: clock.now(),
      expires: 0,
      open: new Set(),
      keeps: new Map(),
      opened: []
    };

    lasting(viewer, approval ? KNOCK_LASTS : sessionExpiresIn);
    viewers.set(viewer.id, viewer);
    on?.({ type: viewer.state, viewer: view(viewer) });

    return viewer;
  };

  /** Redeem the invitation `token`, with the name its form gives, if any. */
  const redeem = async (
    request: IncomingMessage,
    token: string,
    address: string
  ): Promise<Admission> => {
    const form = await formOf(request);
    // Looked for once the form is in: in the meantime, it may have been spent, or expired, or the share closed.
    const invited =
      form === undefined || state !== "open"
        ? undefined
        : matching(invitations, token);

    if (invited === undefined || form === undefined) {
      return REFUSED;
    }

    if (clock.now() >= invited.expires) {
      invitations.delete(invited);

      return REFUSED;
    }

    // Whoever was denied by this invitation, asking again by it from the same browser.
    if (matching(invited.denied, cookieOf(request)) !== undefined) {
      return REFUSED;
    }

    const came = [...viewers.values()].filter(
      (each) => each.invited === invited
    );
    const waiting =
      came.filter((each) => standing(each) === "knocking").length +
      [...invited.denied].filter(({ lapses }) => clock.now() < lapses).length;

    // Not spent on being told so.
    if (waiting >= WAITING_MOST || came.length >= VIEWERS_MOST) {
      return {
        to: "answer",
        answer: answer(
          503,
          {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": PAGE_POLICY
          },
          FULL
        )
      };
    }

    invited.uses -= 1;

    if (invited.uses === 0) {
      invitations.delete(invited);
    }

    const viewer = arrive(request, identityOf(form.get("name")), invited);

    return {
      to: "answer",
      answer: answer(303, {
        location: JOIN,
        "set-cookie": keyFor(viewer, address)
      })
    };
  };

  /** An invitation's link, redeemed by its button; and where the viewer waits to be let in. */
  const join = (
    request: IncomingMessage,
    address: string
  ): Admission | Promise<Admission> => {
    const { value: token } = takeOut(request.url ?? "/", "invite");

    if (token !== undefined) {
      if (request.method === "GET" || request.method === "HEAD") {
        return {
          to: "answer",
          answer: answer(
            200,
            {
              "content-type": "text/html; charset=utf-8",
              "content-security-policy": PAGE_POLICY
            },
            INVITED
          )
        };
      }

      return request.method === "POST"
        ? redeem(request, token, address)
        : REFUSED;
    }

    const key = keyOf(request, address);
    const standsAt = key === undefined ? undefined : standing(key.viewer);

    return standsAt === "knocking"
      ? {
          to: "answer",
          answer: answer(
            200,
            {
              "content-type": "text/html; charset=utf-8",
              "content-security-policy": PAGE_POLICY
            },
            WAITING
          )
        }
      : standsAt === "admitted"
        ? { to: "answer", answer: answer(303, { location: "/" }) }
        : REFUSED;
  };

  const gate: Gate = {
    async admit(request, { host, address, upgrade }: Arrival) {
      if (state !== "open") {
        return REFUSED;
      }

      const target = request.url ?? "/";
      const { value: pass, rest } = takeOut(target, PASS);

      // A WebSocket is let in by its cookie or not at all: it has no page to redeem an invitation from, and no redirect to follow.
      if (upgrade && (pass !== undefined || target.split("?")[0] === JOIN)) {
        return REFUSED;
      }

      if (pass !== undefined) {
        return exchange(pass, address, rest);
      }

      if (host === undefined && target.split("?")[0] === JOIN) {
        return join(request, address);
      }

      const key = keyOf(request, address);

      if (key === undefined || standing(key.viewer) !== "admitted") {
        return REFUSED;
      }

      strip(request);

      if (host !== undefined) {
        use(key.viewer, host);
      }

      return entering(key.viewer);
    }
  };

  const viewer = (id: string): Held => {
    const found = viewers.get(id);

    if (found !== undefined) {
      standing(found);
    }

    if (found === undefined || !viewers.has(id)) {
      throw new Error(`terrarium: no viewer ${id} is here.`);
    }

    return found;
  };

  /** Open an entrance for an address to lead to. */
  const listen = async (host: string | undefined): Promise<Entrance> => {
    if (state !== "opening" && state !== "open") {
      throw new Error(`terrarium: a share that's ${state} has no entrances.`);
    }

    if (entrances.size + starting >= ADDRESSES_MOST) {
      throw new Error(
        `terrarium: a share has ${String(ADDRESSES_MOST)} addresses at most.`
      );
    }

    starting += 1;

    try {
      const opened = await entrance({
        gate,
        host,
        faces: () => faces,
        inside
      });
      const mine: Entrance = {
        target: opened.target,
        [Symbol.asyncDispose]: async () => {
          entrances.delete(mine);
          await opened[Symbol.asyncDispose]();
        }
      };

      entrances.add(mine);

      return mine;
    } finally {
      starting -= 1;
    }
  };

  const close = once(async () => {
    const was = state;

    turn("close");
    closing.abort();

    if (was === "idle") {
      return;
    }

    // The gate turns everyone away from here on, and everyone already in is let go.
    for (const each of viewers.values()) {
      move(each, "revoke");
    }

    invitations.clear();
    addresses.clear();
    await opening?.catch(() => undefined);

    try {
      // The entrances first: whatever is still at an address, there's nothing at the end of it.
      await Promise.all(
        [...entrances].map(async (each) => each[Symbol.asyncDispose]())
      );
      await giver?.[Symbol.asyncDispose]();
    } finally {
      turn("closed");
      on?.({ type: "closed" });
    }
  });

  return {
    get state() {
      return state;
    },
    async open() {
      turn("open");

      const watching = watch();
      /** Settled once the app's tunnel is connected. */
      const connected = Promise.withResolvers<undefined>();

      opening = (async (): Promise<void> => {
        const found = await given({
          listen,
          signal: closing.signal,
          waiting: (host, next) => {
            const lent = host === undefined ? undefined : addresses.get(host);

            if (host === undefined) {
              awaiting = next;

              if (next !== "connecting") {
                connected.resolve(undefined);
              }
            } else if (lent !== undefined) {
              lent.awaiting = next;
            }
          }
        });

        giver = found;
        void prepareAfter(Promise.race([connected.promise, found.app]));

        const app = await found.app;

        // Closed while it was opening.
        if (state !== "opening") {
          return;
        }

        faces = {
          app,
          origin: (host): string | undefined => found.origin(host),
          host: (authority): string | undefined => found.host(authority),
          open: async (host): Promise<string | undefined> => found.open(host),
          close: async (host): Promise<void> => found.close(host)
        };
        turn("opened");
        on?.({ type: "opened", app });
        tellFailed();
      })();

      try {
        await opening;
      } catch (error) {
        await close();
        throw error;
      } finally {
        watching[Symbol.dispose]();
      }
    },
    close,
    prepare,
    // With approval, a link anyone may pass on, as a preview's is: nobody gets in by it without the developer. Without, it's all that keeps anyone out, so it's good once, briefly.
    invite({
      expiresIn = approval ? Infinity : 10 * MINUTE,
      uses = approval ? Infinity : 1
    } = {}) {
      if (state !== "open" || faces === undefined) {
        throw new Error(`terrarium: a share that's ${state} invites nobody.`);
      }

      positive(expiresIn, "expiresIn");

      if (!Number.isInteger(positive(uses, "uses")) && uses !== Infinity) {
        throw new RangeError(
          `terrarium: uses must be a whole number, or Infinity, not ${String(uses)}.`
        );
      }

      const now = clock.now();

      for (const each of invitations) {
        if (now >= each.expires) {
          invitations.delete(each);
        }
      }

      const { token, digest } = mint();
      const invited: Invited = {
        digest,
        expires: now + expiresIn,
        uses,
        denied: new Set(),
        invitation: {
          url: `${faces.app}${JOIN}?invite=${token}`,
          expires: now + expiresIn,
          uses,
          revoke: () => {
            invitations.delete(invited);

            for (const each of viewers.values()) {
              if (each.invited === invited && each.state === "knocking") {
                move(each, "revoke");
              }
            }
          }
        }
      };

      invitations.add(invited);

      return invited.invitation;
    },
    invitations: () =>
      [...invitations]
        .filter(({ expires }) => clock.now() < expires)
        .map(({ invitation }) => invitation),
    viewers: () => [...viewers.values()].map((each) => view(each)),
    admit: (id) => {
      move(viewer(id), "admit");
    },
    deny: (id) => {
      move(viewer(id), "deny");
    },
    revoke: (id) => {
      move(viewer(id), "revoke");
    },
    [Symbol.asyncDispose]: close
  };
};
