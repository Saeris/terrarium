import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { once } from "./lifetime";
import {
  rewrite,
  type Admission,
  type Entering,
  type Faces,
  type FaceSets,
  type Gate
} from "./outside";

/**
 * Sharing the dev server with someone on another device, as a link to what's being worked on: the door answers at a set of outside addresses, such as tunnels', behind a gate that lets in only those the developer invited and, unless they say otherwise, admitted. Whoever gets in reaches the whole sandbox, every account in it, and through the dev server the project's source, so the gate stands in front of all of it.
 *
 * An invitation is a link to the share's app address, good for ten minutes and one use unless said otherwise. Redeeming it makes the browser a viewer, who knocks until the developer admits or denies them. An admitted viewer has a cookie at each of the share's addresses: each is a host of its own, which no cookie spans, so whenever the door sends the viewer from one address to another it hands them a pass, good once, for a minute, and only there, which the gate there exchanges for a cookie of its own before anything else sees it. Every secret is 32 random bytes, kept only as its digest, and compared in constant time.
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

/** Someone who redeemed an invitation, as the developer sees them. */
export interface Viewer {
  /** What the developer names them by: not a secret. */
  readonly id: number;
  readonly state: ViewerState;
  /** What their browser said it is. */
  readonly userAgent: string | undefined;
  /** When they redeemed their invitation, and when they're let in no longer, in milliseconds since the epoch. */
  readonly since: number;
  readonly expires: number;
}

/** A viewer as the share holds them. */
interface Held {
  readonly id: number;
  state: ViewerState;
  readonly userAgent: string | undefined;
  readonly since: number;
  readonly expires: number;
  /** Their WebSockets, closed when they're let in no longer. */
  readonly sockets: Set<Duplex>;
  /** Their expiry, once it's set. */
  timer?: Disposable;
}

/** What a share tells of itself as it happens: its opening, with the app's address, its closing, and every viewer's every step. */
export type ShareEvent =
  | { readonly type: "opened"; readonly app: string }
  | { readonly type: "closed" }
  | { readonly type: ViewerState; readonly viewer: Viewer };

export interface ShareOptions {
  /** The sets of faces the dev server's door answers at, which the share's join while it's open. */
  readonly sets: FaceSets;
  /** The share's addresses: asked for when it opens, and let go of when it closes. */
  readonly faces: () => Promise<Faces & AsyncDisposable>;
  /** Whether a viewer who redeems an invitation waits for the developer to admit them, as they do unless this is false. */
  readonly approval?: boolean;
  /** How long a viewer is let in for, in milliseconds: 8 hours unless said. */
  readonly sessionExpiresIn?: number;
  readonly clock?: Clock;
  /** Told whatever the share tells of itself. */
  readonly on?: (event: ShareEvent) => void;
}

export interface InviteOptions {
  /** How long the invitation can be redeemed for, in milliseconds: 10 minutes unless said. */
  readonly expiresIn?: number;
  /** How many times: once unless said. */
  readonly uses?: number;
}

export interface Invitation {
  /** The link to give whoever is invited. */
  readonly url: string;
  /** When it can be redeemed no longer, in milliseconds since the epoch. */
  readonly expires: number;
  /** Make it redeemable no longer. */
  revoke(): void;
}

export interface Share extends AsyncDisposable {
  readonly state: ShareState;
  /** Get the share's addresses and answer at them, behind the gate. */
  open(): Promise<void>;
  /** Let every viewer go, closing their WebSockets, and let go of the share's addresses. */
  close(): Promise<void>;
  invite(options?: InviteOptions): Invitation;
  /** Everyone who has redeemed an invitation, in the order they did. */
  viewers(): Viewer[];
  admit(id: number): void;
  deny(id: number): void;
  revoke(id: number): void;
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

/** What an invitation's link shows: a button that redeems it. Not redeemed by opening the link, which a chat app's link preview does before anyone has clicked it. */
const INVITED = page(
  "Invited",
  `<p>You've been invited to see a development server.</p><form method="post"><button>Ask to join</button></form>`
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

const positive = (value: number, what: string, most = Infinity): number => {
  if (!Number.isFinite(value) || value <= 0 || value > most) {
    throw new RangeError(
      `terrarium: ${what} must be a positive number${most === Infinity ? "" : ` no more than ${String(most)}`}, not ${String(value)}.`
    );
  }

  return value;
};

export const share = ({
  sets,
  faces: given,
  approval = true,
  sessionExpiresIn = 8 * HOUR,
  clock = realTime,
  on
}: ShareOptions): Share => {
  positive(sessionExpiresIn, "sessionExpiresIn", LONGEST);

  let state: ShareState = "idle";
  let faces: (Faces & AsyncDisposable) | undefined;
  let opening: Promise<void> | undefined;
  let registration: Disposable | undefined;
  let count = 0;
  const viewers = new Map<number, Held>();
  const invitations = new Set<Invited>();
  const keys = new Set<Key>();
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
    userAgent,
    since,
    expires
  }: Held): Viewer => ({
    id,
    state: is,
    userAgent,
    since,
    expires
  });

  const move = (viewer: Held, step: ViewerStep): void => {
    const next = VIEWER[viewer.state][step];

    if (next === undefined) {
      throw new Error(
        `terrarium: viewer ${String(viewer.id)} is ${viewer.state}, so can't be ${DONE[step]}.`
      );
    }

    viewer.state = next;

    if (next !== "admitted") {
      viewer.timer?.[Symbol.dispose]();

      for (const socket of viewer.sockets) {
        socket.destroy();
      }

      viewer.sockets.clear();

      for (const key of keys) {
        if (key.viewer === viewer) {
          keys.delete(key);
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
    const seconds = Math.max(
      0,
      Math.ceil((viewer.expires - clock.now()) / SECOND)
    );

    keys.add({ digest, viewer, address });

    return `${COOKIE}=${token}; Path=/; Max-Age=${String(seconds)}; Secure; HttpOnly; SameSite=Lax`;
  };

  /** The viewer whose cookie at `address` a request carries, if it does. */
  const keyOf = (
    request: IncomingMessage,
    address: string
  ): Key | undefined => {
    const key = matching(keys, cookieOf(request));

    return key?.address === address ? key : undefined;
  };

  const entering = (viewer: Held): Entering => ({
    to: "enter",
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
      carried.search = `${carried.search === "" ? "?" : `${carried.search}&`}${PASS}=${token}`;

      return carried.href;
    },
    hold(socket) {
      if (viewer.state !== "admitted") {
        socket.destroy();

        return;
      }

      viewer.sockets.add(socket);
      socket.once("close", () => {
        viewer.sockets.delete(socket);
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
  const arrive = (request: IncomingMessage): Held => {
    const now = clock.now();

    count += 1;

    const viewer: Held = {
      id: count,
      state: approval ? "knocking" : "admitted",
      userAgent: request.headers["user-agent"],
      since: now,
      expires: now + sessionExpiresIn,
      sockets: new Set()
    };

    viewer.timer = clock.after(sessionExpiresIn, () => {
      standing(viewer);
    });
    viewers.set(viewer.id, viewer);
    on?.({ type: viewer.state, viewer: view(viewer) });

    return viewer;
  };

  /** An invitation's link, redeemed by its button; and where the viewer waits to be let in. */
  const join = (request: IncomingMessage, address: string): Admission => {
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

      const invited = matching(invitations, token);

      if (invited === undefined || request.method !== "POST") {
        return REFUSED;
      }

      if (clock.now() >= invited.expires) {
        invitations.delete(invited);

        return REFUSED;
      }

      invited.uses -= 1;

      if (invited.uses === 0) {
        invitations.delete(invited);
      }

      const viewer = arrive(request);

      return {
        to: "answer",
        answer: answer(303, {
          location: JOIN,
          "set-cookie": keyFor(viewer, address)
        })
      };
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
    admit(request, { host }) {
      if (state !== "open") {
        return REFUSED;
      }

      const address = (request.headers.host ?? "").toLowerCase();
      const target = request.url ?? "/";
      const { value: pass, rest } = takeOut(target, PASS);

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

      return entering(key.viewer);
    }
  };

  const viewer = (id: number): Held => {
    const found = viewers.get(id);

    if (found === undefined) {
      throw new Error(`terrarium: no viewer ${String(id)} has joined.`);
    }

    standing(found);

    return found;
  };

  const close = once(async () => {
    const was = state;

    turn("close");

    if (was === "idle") {
      return;
    }

    await opening?.catch(() => undefined);

    // The gate turns everyone away from here on, while the addresses close, before the door stops answering at them: in between, a request there would reach the dev server ungated.
    for (const each of viewers.values()) {
      if (each.state === "knocking" || each.state === "admitted") {
        move(each, "revoke");
      }
    }

    invitations.clear();

    try {
      await faces?.[Symbol.asyncDispose]();
    } finally {
      registration?.[Symbol.dispose]();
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
      opening = (async (): Promise<void> => {
        faces = await given();

        // Closed while it was opening.
        if (state !== "opening") {
          return;
        }

        registration = sets.add(faces, gate);
        turn("opened");
        on?.({ type: "opened", app: faces.app });
      })();

      try {
        await opening;
      } catch (error) {
        await close();
        throw error;
      }
    },
    close,
    invite({ expiresIn = 10 * MINUTE, uses = 1 } = {}) {
      if (state !== "open" || faces === undefined) {
        throw new Error(`terrarium: a share that's ${state} invites nobody.`);
      }

      positive(expiresIn, "expiresIn");

      if (!Number.isInteger(positive(uses, "uses"))) {
        throw new RangeError(
          `terrarium: uses must be a whole number, not ${String(uses)}.`
        );
      }

      const now = clock.now();

      for (const each of invitations) {
        if (now >= each.expires) {
          invitations.delete(each);
        }
      }

      const { token, digest } = mint();
      const invited: Invited = { digest, expires: now + expiresIn, uses };

      invitations.add(invited);

      return {
        url: `${faces.app}${JOIN}?invite=${token}`,
        expires: invited.expires,
        revoke: () => {
          invitations.delete(invited);
        }
      };
    },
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
