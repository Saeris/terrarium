import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type RequestListener
} from "node:http";
import { connect, type AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { describe, expect, it, vi } from "vite-plus/test";
import { door, entrance, REFUSAL, type Faces, type Inside } from "../outside";
import {
  ADDRESSES_EACH,
  ADDRESSES_MOST,
  share,
  ADDRESSES_AHEAD,
  type Clock,
  type Giver,
  type Opening,
  type Share,
  type ShareEvent,
  type ShareOptions
} from "../share";
import { standIn, switchboard, tunnels, type Tunnels } from "./tunnel";

vi.mock(import("node:crypto"), async (original) => {
  const crypto = await original();

  return {
    ...crypto,
    timingSafeEqual: vi.fn<typeof crypto.timingSafeEqual>(
      crypto.timingSafeEqual
    )
  };
});

/**
 * A share opens the whole sandbox, every account in it, and through the dev server the project's source, to a browser on another device. So nothing at its addresses may reach the door, the dev server or the sandbox unless the gate let it in: only someone the developer invited, by a link good for a short while and a single use, and admitted. And it must be able to take that back at once, WebSockets and all. Each of the share's addresses is a host of its own, which no cookie spans: a viewer carries a pass between them, good once, briefly, and only where it was made for, which nothing behind the gate ever sees.
 */

const APP = "web.internal";
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

interface Answer {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

/** What a browser gets when it asks for `path` at `host`, through what listens on `port`. */
const ask = async (
  port: number,
  host: string,
  {
    path = "/",
    method = "GET",
    headers = {},
    body
  }: {
    path?: string;
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {}
): Promise<Answer> =>
  new Promise((resolve, reject) => {
    httpRequest(
      { host: "127.0.0.1", port, path, method, headers: { ...headers, host } },
      (response) => {
        let said = "";

        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          said += chunk;
        });
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: said
          });
        });
        response.on("error", reject);
      }
    )
      .on("error", reject)
      .end(body);
  });

/** Open a WebSocket as Vite's hot reloading does, at `host` through what listens on `port`: its socket, if the dev server took it, or undefined if it was turned away. */
const socketAt = async (
  port: number,
  host: string,
  headers: Record<string, string> = {}
): Promise<Duplex | undefined> =>
  new Promise((resolve) => {
    httpRequest({
      host: "127.0.0.1",
      port,
      path: "/?token=hot",
      headers: {
        ...headers,
        host,
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": randomBytes(16).toString("base64"),
        "sec-websocket-protocol": "vite-hmr"
      }
    })
      .on("upgrade", (_, socket) => {
        resolve(socket);
      })
      .on("response", (response) => {
        response.resume();
        resolve(undefined);
      })
      .on("error", () => {
        resolve(undefined);
      })
      .end();
  });

/** Say `text` to what listens on `port`, and hear everything it says back until it hangs up; or, with `reset`, hang up on it at once. */
const say = async (
  port: number,
  text: string,
  reset = false
): Promise<string> =>
  new Promise((resolve) => {
    let heard = "";
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(text, "latin1", () => {
        if (reset) {
          setTimeout(() => socket.resetAndDestroy(), 20);
        }
      });
    });

    socket.on("data", (chunk) => {
      heard += String(chunk);
    });
    socket.on("error", () => undefined);
    socket.on("close", () => {
      resolve(heard);
    });
  });

const closing = async (socket: Duplex | undefined): Promise<void> =>
  new Promise((resolve) => {
    if (socket === undefined || socket.destroyed) {
      resolve();

      return;
    }

    socket.once("close", () => {
      resolve();
    });
  });

/** The gate's cookie, as a browser sends it back, from what set it. */
const cookieIn = ({ headers }: Answer): string =>
  headers["set-cookie"]?.[0]?.split(";")[0] ?? "";

/** The pass a location carries, and the location without it. */
const passIn = (location: string | undefined): string =>
  /[?&]terrarium-pass=(?<pass>[\w-]+)/u.exec(location ?? "")?.groups?.[
    "pass"
  ] ?? "";

/** A clock the test turns, whose timers go off as it does. */
interface Turned extends Clock {
  advance(ms: number): void;
}

const turned = (): Turned => {
  let now = 1_000_000;
  const timers = new Set<{ readonly at: number; readonly fire: () => void }>();

  return {
    now: () => now,
    after(ms, then) {
      const timer = { at: now + ms, fire: then };

      timers.add(timer);

      return {
        [Symbol.dispose]: () => {
          timers.delete(timer);
        }
      };
    },
    advance(ms) {
      now += ms;

      for (const timer of timers) {
        if (timer.at <= now) {
          timers.delete(timer);
          timer.fire();
        }
      }
    }
  };
};

/** Faces that lead nowhere, for a share that nobody visits. */
const nowhere = (): Faces & AsyncDisposable => ({
  app: "http://app.nowhere.example",
  origin: () => undefined,
  open: async () => undefined,
  close: async () => undefined,
  host: () => undefined,
  async [Symbol.asyncDispose]() {
    // Nothing to let go of.
  }
});

const outside = (): undefined => undefined;

interface Shared extends AsyncDisposable {
  readonly share: Share;
  /** The share's faces, and its app's address among them. */
  readonly set: Tunnels;
  readonly app: string;
  /** Where each of its addresses' tunnels leads, and the dev server it leads into. */
  readonly board: Map<string, number>;
  readonly inside: () => Inside | undefined;
  /** The stand-in for tunnels' port, and the dev server's. */
  readonly tunnel: number;
  readonly port: number;
  /** Everything that reached the app, the sandbox, and the dev server's WebSockets. */
  readonly seen: IncomingMessage[];
  readonly asked: IncomingHttpHeaders[];
  readonly upgraded: IncomingMessage[];
  readonly events: ShareEvent[];
  readonly clock: Turned;
  /** The address `host`, one of the sandbox's, has in the share. */
  at(host: string): string;
}

const listen = async (
  handler: RequestListener,
  prepare?: (server: ReturnType<typeof createServer>) => void
): Promise<{ port: number } & AsyncDisposable> => {
  const server = createServer(handler);

  prepare?.(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });

  return {
    port: (server.address() as AddressInfo).port,
    async [Symbol.asyncDispose]() {
      server.closeAllConnections();
      await new Promise((resolve) => {
        server.close(resolve);
      });
    }
  };
};

/** The hosts the tests' sandbox has servers at. */
const served = [
  "alice",
  "bob",
  ...Array.from({ length: 12 }, (_, at) => `pds${String(at)}`)
].map((name) => `${name}.terrarium.test`);

const pds = (at: number): string => `pds${String(at)}.terrarium.test`;

/** A dev server behind the door, as the app at web.internal, which answers with `app`, with a sandbox that answers with `sandbox`, a stand-in for tunnels in front of it, and a share open at the tunnels' addresses, `hosts` among them already. */
const sharing = async ({
  hosts = ["alice.terrarium.test"],
  give = (found) => found,
  app = (_, response) => {
    response.writeHead(200, { "content-type": "text/plain" }).end("the app");
  },
  sandbox = (_, response) => {
    response
      .writeHead(200, { "content-type": "text/plain" })
      .end("the sandbox");
  },
  ...options
}: {
  hosts?: readonly string[];
  /** What gives the share its addresses, made of the tunnels it would have been given. */
  give?: (found: Tunnels, opening: Opening) => Giver;
  app?: RequestListener;
  sandbox?: RequestListener;
} & Partial<ShareOptions> = {}): Promise<Shared> => {
  await using stack = new AsyncDisposableStack();
  const seen: IncomingMessage[] = [];
  const asked: IncomingHttpHeaders[] = [];
  const upgraded: IncomingMessage[] = [];
  const events: ShareEvent[] = [];
  const clock = turned();
  const sockets = new Set<Duplex>();
  const control = stack.use(
    await listen((request, response) => {
      if (request.url === "/hosts") {
        response.end(JSON.stringify(served));

        return;
      }

      asked.push(request.headers);
      sandbox(request, response);
    })
  );
  let listening = 0;
  let inside: Inside | undefined;
  const options_ = {
    control: `http://127.0.0.1:${String(control.port)}`,
    app: APP,
    port: () => listening
  };
  const dev = stack.use(
    await listen(
      (request, response) => {
        door(options_)(request, response, () => {
          seen.push(request);
          app(request, response);
        });
      },
      (server) => {
        server.on("upgrade", (request: IncomingMessage, socket: Duplex) => {
          upgraded.push(request);
          sockets.add(socket);
          socket.on("error", () => undefined);
          socket.write(
            "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n"
          );
        });
        // Something that hears requests expecting to be told to go on, which Node then gives no `request` for.
        server.on("checkContinue", (request: IncomingMessage, response) => {
          seen.push(request);
          response.writeHead(200).end();
        });
        inside = { ...options_, server };
      }
    )
  );

  listening = dev.port;
  stack.defer(() => {
    for (const socket of sockets) {
      socket.destroy();
    }
  });

  const board = switchboard();
  const tunnel = stack.use(await standIn((at) => board.get(at)));
  let set: Tunnels | undefined;
  const shared = share({
    inside: () => inside,
    faces: async (opening) => {
      set = await tunnels(tunnel.port, board, hosts)(opening);

      return give(set, opening);
    },
    clock,
    on: (event) => {
      events.push(event);
    },
    ...options
  });

  stack.use(shared);
  await shared.open();

  if (set === undefined) {
    throw new Error("The share opened without its tunnels.");
  }

  const given = set;
  const moved = stack.move();

  return {
    share: shared,
    set: given,
    app: new URL(given.app).host,
    board,
    inside: () => inside,
    tunnel: tunnel.port,
    port: dev.port,
    seen,
    asked,
    upgraded,
    events,
    clock,
    at: (host) => new URL(given.origin(host) ?? "http://nowhere").host,
    [Symbol.asyncDispose]: async () => moved.disposeAsync()
  };
};

/** Redeem an invitation as a browser does: open its link, then press its button. */
const redeem = async (
  { tunnel }: Shared,
  url: string,
  headers: Record<string, string> = {},
  body?: string
): Promise<Answer> => {
  const { host, pathname, search } = new URL(url);

  return ask(tunnel, host, {
    path: `${pathname}${search}`,
    method: "POST",
    headers,
    ...(body !== undefined && { body })
  });
};

/** Redeem an invitation giving `name`, as its page's form posts it. */
const named = async (
  shared: Shared,
  url: string,
  name: string
): Promise<Answer> =>
  redeem(
    shared,
    url,
    { "content-type": "application/x-www-form-urlencoded" },
    new URLSearchParams({ name }).toString()
  );

/** A viewer the host has let in: their id, and the cookie they have at the app's address. */
const admitted = async (
  shared: Shared
): Promise<{ id: string; cookie: string }> => {
  const cookie = cookieIn(await redeem(shared, shared.share.invite().url));
  const { id } = shared.share.viewers().at(-1) ?? { id: "" };

  if (shared.share.viewers().at(-1)?.state === "knocking") {
    shared.share.admit(id);
  }

  return { id, cookie };
};

/** Send `viewer` to `host` by the door's path, and what they're told. */
const goTo = async (
  { tunnel, app }: Shared,
  { cookie }: { cookie: string },
  host: string
): Promise<{ status: number; location: string }> => {
  const { status, headers } = await ask(tunnel, app, {
    path: `/@terrarium/go?to=${encodeURIComponent(`https://${host}/`)}`,
    headers: { cookie }
  });

  return { status, location: headers.location ?? "" };
};

/** Have each address asked for from here on take until the test says, as a tunnel's may take minutes: what's been asked for, each to be let through or failed, and the share's asking and taking back. Taking one back while it's being set up gives up on it. */
const slowly = ({ set }: Shared) => {
  const asked = new Map<string, PromiseWithResolvers<undefined>>();
  const real = set.open.bind(set);
  const open = vi.spyOn(set, "open").mockImplementation(async (host) => {
    const settled = Promise.withResolvers<undefined>();

    asked.set(host, settled);
    await settled.promise;

    return asked.has(host) ? real(host) : undefined;
  });
  const close = vi.spyOn(set, "close").mockImplementation(async (host) => {
    const settled = asked.get(host);

    asked.delete(host);
    settled?.resolve(undefined);
  });

  return { asked, open, close };
};

/** Ask for `host`'s address by the door's path as `viewer`, and wait as long as a request does for one that isn't there yet. */
const waitFor = async (
  { tunnel, app, clock }: Shared,
  { cookie }: { cookie: string },
  host: string
): Promise<Answer> => {
  const after = vi.spyOn(clock, "after");
  const asking = ask(tunnel, app, {
    path: `/@terrarium/go?to=${encodeURIComponent(`https://${host}/x`)}`,
    headers: { cookie }
  });

  await vi.waitFor(() => {
    expect(after).toHaveBeenCalledWith(8000, expect.any(Function));
  });
  after.mockRestore();
  clock.advance(8000);

  return asking;
};

/** Everything told of the share's addresses, and nothing of its viewers. */
const toldOf = ({ events }: Shared): ShareEvent[] =>
  events.filter(({ type }) =>
    ["slow", "preparing", "unprepared", "delayed", "unreachable"].includes(type)
  );

/** Before a share has said whom to tell what an address is waiting on. */
const nobody: Opening["waiting"] = () => undefined;

/** Addresses each of which takes until the test lets it through, or fails it, from the first: what's been asked for, in order, and what tells the share what each is waiting on. Given up on when the share closes, as cloudflared's are. */
const held = () => {
  const asked: string[] = [];
  const holds = new Map<string, PromiseWithResolvers<undefined>>();
  let tell = nobody;

  return {
    asked,
    holds,
    waiting: (...said: Parameters<Opening["waiting"]>) => {
      tell(...said);
    },
    give: (found: Tunnels, { signal, waiting }: Opening): Giver => {
      tell = waiting;

      return {
        ...found,
        async open(host) {
          const hold = Promise.withResolvers<undefined>();

          asked.push(host);
          holds.set(host, hold);
          signal.addEventListener("abort", () => {
            hold.reject(new Error("no longer wanted"));
          });
          await hold.promise;

          return found.open(host);
        }
      };
    }
  };
};

/** What's the same of every refusal: what a browser is told. */
const told = ({ status, headers, body }: Answer): object => ({
  status,
  body,
  type: headers["content-type"],
  cache: headers["cache-control"],
  referrer: headers["referrer-policy"],
  cookie: headers["set-cookie"],
  location: headers.location
});

const REFUSED = {
  status: 403,
  body: REFUSAL,
  type: "text/plain; charset=utf-8",
  cache: "private, no-store",
  referrer: "no-referrer",
  cookie: undefined,
  location: undefined
};

/** An app whose sign-in sends the browser to alice's PDS, which has an address in the share already, or to bob's, which has none yet; or to itself. */
const signingIn: RequestListener = (request, response) => {
  const to = new Map([
    ["/sign-in", "https://alice.terrarium.test/oauth/authorize?request_uri=1"],
    ["/later", "https://bob.terrarium.test/oauth/authorize?request_uri=2"],
    ["/self", `https://${APP}/x`]
  ]).get(request.url ?? "");

  if (to === undefined) {
    response.writeHead(200).end(request.url);

    return;
  }

  response.writeHead(302, { location: to }).end();
};

/** Alice's PDS, sending the browser back to the app once she's signed in, with what an OAuth callback carries. */
const back: RequestListener = (request, response) => {
  if (request.headers["x-terrarium-url"]?.includes("/redirect")) {
    response
      .writeHead(302, {
        location: `https://${APP}/callback?code=1&state=a%2Fb&iss=https%3A%2F%2Falice.terrarium.test`
      })
      .end();

    return;
  }

  response.writeHead(200).end("alice's PDS");
};

describe("a share", () => {
  describe("in front of its addresses", () => {
    // Every path matters: `/@vite/client` carries the hot-reloading token, `/@fs/` serves any file the dev server can read, the door's path opens tunnels, and a sandbox host's address reaches every account.
    it("turns away everything a browser it hasn't let in asks for, before the door, the dev server or the sandbox sees any of it", async () => {
      await using shared = await sharing();
      const { tunnel, app } = shared;
      const alice = shared.at("alice.terrarium.test");
      const asked = await Promise.all(
        [
          [app, "/"],
          [app, "/@vite/client"],
          [app, "/@fs/C:/project/package.json"],
          [
            app,
            `/@terrarium/go?to=${encodeURIComponent("https://bob.terrarium.test/")}`
          ],
          [app, "/@terrarium/join"],
          [alice, "/xrpc/com.atproto.server.describeServer"]
        ].map(async ([host = "", path = "/"]) =>
          told(await ask(tunnel, host, { path }))
        )
      );
      const posted = await ask(tunnel, app, {
        path: "/sign-in",
        method: "POST",
        body: "handle=alice.test"
      });
      const madeUp = await ask(tunnel, app, {
        headers: {
          cookie: `__Host-terrarium=${randomBytes(32).toString("base64url")}`
        }
      });
      const socket = await socketAt(tunnel, app);

      expect([...asked, told(posted), told(madeUp)]).toEqual(
        Array.from({ length: 8 }, () => REFUSED)
      );
      expect(socket).toBeUndefined();
      expect(shared.seen).toEqual([]);
      expect(shared.asked).toEqual([]);
      expect(shared.upgraded).toEqual([]);
      expect(shared.set.opened).toEqual([]);
    });

    // A plugin may listen on the dev server for more than requests, such as those that expect `100 Continue`, which Node then gives it instead of as a `request`. None of that is within reach: what's heard at a share's address is heard by its entrance.
    it("hands the dev server nothing but requests and WebSockets, once they're let in", async () => {
      await using shared = await sharing();
      const { cookie } = await admitted(shared);
      const expecting = async (
        headers: Record<string, string>
      ): Promise<Answer> =>
        ask(shared.board.get(shared.app) ?? 0, shared.app, {
          method: "POST",
          headers: { ...headers, expect: "100-continue" },
          body: "x"
        });

      expect(told(await expecting({}))).toEqual(REFUSED);
      expect(shared.seen).toEqual([]);
      await expect(expecting({ cookie })).resolves.toMatchObject({
        status: 200,
        body: "the app"
      });
      await expect(
        say(
          shared.board.get(shared.app) ?? 0,
          `CONNECT ${shared.app} HTTP/1.1\r\nHost: ${shared.app}\r\nCookie: ${cookie}\r\n\r\n`
        )
      ).resolves.toBe("");
      expect(shared.seen).toHaveLength(1);
    });

    // Only the app's dev server takes WebSockets, and it says nothing to one that isn't its own: a client asking a PDS for its firehose waited for good, on a socket the wrong server held.
    it("turns away a WebSocket for another of the sandbox's hosts at once, whoever it's from", async () => {
      await using shared = await sharing();
      const { host, pathname, search } = new URL(
        (await goTo(shared, await admitted(shared), "alice.terrarium.test"))
          .location
      );
      const cookie = cookieIn(
        await ask(shared.tunnel, host, { path: `${pathname}${search}` })
      );

      await expect(
        ask(shared.tunnel, host, { headers: { cookie } })
      ).resolves.toMatchObject({ status: 200, body: "the sandbox" });
      await expect(
        socketAt(shared.tunnel, host, { cookie })
      ).resolves.toBeUndefined();
      expect(shared.upgraded).toEqual([]);
    });

    it("has no entrance without a gate", async () => {
      await expect(
        // @ts-expect-error -- what's tested: there's no opening one without a gate.
        entrance({ host: undefined, faces: outside, inside: outside })
      ).rejects.toThrow(TypeError);
    });

    // Redeeming reads a form, which a WebSocket hasn't got: one that said it had, and hung up, once took the dev server down.
    it("redeems nothing for a WebSocket, and outlives one that hangs up", async () => {
      await using shared = await sharing();
      const { pathname, search } = new URL(shared.share.invite().url);
      const port = shared.board.get(shared.app) ?? 0;
      const upgrading = `POST ${pathname}${search} HTTP/1.1\r\nHost: ${shared.app}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: 100\r\n\r\nname=`;

      await expect(say(port, upgrading)).resolves.toBe("");
      await expect(say(port, upgrading, true)).resolves.toBe("");
      // Nor for a request that stops halfway.
      await say(
        port,
        upgrading.replace("Connection: Upgrade\r\nUpgrade: websocket\r\n", ""),
        true
      );
      await expect(
        ask(shared.tunnel, shared.app, { path: `${pathname}${search}` })
      ).resolves.toMatchObject({ status: 200 });
      expect(shared.share.viewers()).toEqual([]);
    });

    // A restart, or a plugin taken out of the config, leaves a moment, or longer, with no dev server to lead into.
    it("turns everyone away while there's no dev server behind it", async () => {
      await using shared = await sharing({ inside: outside });

      const { pathname, search } = new URL(shared.share.invite().url);

      expect(
        told(
          await ask(shared.tunnel, shared.app, { path: `${pathname}${search}` })
        )
      ).toEqual(REFUSED);
      await expect(
        socketAt(shared.tunnel, shared.app)
      ).resolves.toBeUndefined();
      expect(shared.seen).toEqual([]);
    });
  });

  describe("invitations", () => {
    it("let a viewer in once the host admits them, telling the host who knocked, and nothing of the gate's reaches the app", async () => {
      await using shared = await sharing({
        app: (request, response) => {
          response.writeHead(200).end(request.headers.cookie);
        }
      });
      const { tunnel, app, share: hosting } = shared;
      const invitation = hosting.invite();
      const { host, pathname, search } = new URL(invitation.url);
      const token = new URLSearchParams(search).get("invite") ?? "";

      expect(`${host}${pathname}`).toBe(`${app}/@terrarium/join`);
      expect(token).toMatch(/^[\w-]{43}$/u);
      expect(Buffer.from(token, "base64url")).toHaveLength(32);
      // With approval, a link to pass around, as a preview's is: nobody gets in by it without the host.
      expect(invitation).toMatchObject({ expires: Infinity, uses: Infinity });

      // Opening the link redeems nothing: a chat app's preview of it would spend it.
      const link = await ask(tunnel, app, { path: `${pathname}${search}` });

      expect(link).toMatchObject({
        status: 200,
        headers: {
          "cache-control": "private, no-store",
          "referrer-policy": "no-referrer"
        }
      });
      expect(link.headers["set-cookie"]).toBeUndefined();
      expect(link.body).toContain(`<form method="post">`);
      expect(link.body).toContain(
        `<input name="name" maxlength="40" autocomplete="nickname">`
      );
      expect(link.body).toContain(`<button>Ask to join</button>`);
      expect(hosting.viewers()).toEqual([]);

      const redeemed = await redeem(
        shared,
        invitation.url,
        {
          "user-agent": "Example/1.0",
          "content-type": "application/x-www-form-urlencoded"
        },
        "name=Ada+Lovelace"
      );
      const cookie = cookieIn(redeemed);

      expect(redeemed).toMatchObject({
        status: 303,
        headers: {
          location: "/@terrarium/join",
          "cache-control": "private, no-store",
          "referrer-policy": "no-referrer"
        }
      });
      expect(redeemed.headers["set-cookie"]).toEqual([
        expect.stringMatching(
          /^__Host-terrarium=[\w-]{43}; Path=\/; Max-Age=29400; Secure; HttpOnly; SameSite=Lax$/u
        )
      ]);
      expect(shared.events.at(-1)).toEqual({
        type: "knocking",
        viewer: {
          id: expect.stringMatching(/^[0-9a-f]{10}$/u),
          state: "knocking",
          identity: { kind: "named", name: "Ada Lovelace" },
          userAgent: "Example/1.0",
          from: "127.0.0.1",
          since: shared.clock.now(),
          // The knock's own time: a viewer's eight hours start when they're let in.
          expires: shared.clock.now() + 10 * MINUTE
        }
      });

      // Knocking: a page that asks again by itself, and nothing else.
      const waiting = await ask(tunnel, app, {
        path: "/@terrarium/join",
        headers: { cookie }
      });

      expect(waiting).toMatchObject({
        status: 200,
        headers: {
          "cache-control": "private, no-store",
          "referrer-policy": "no-referrer"
        }
      });
      expect(waiting.body).toContain(`<meta http-equiv="refresh" content="2">`);
      expect(told(await ask(tunnel, app, { headers: { cookie } }))).toEqual(
        REFUSED
      );

      hosting.admit(hosting.viewers()[0]?.id ?? "");
      expect(hosting.viewers()).toMatchObject([
        { state: "admitted", expires: shared.clock.now() + 8 * HOUR }
      ]);

      await expect(
        ask(tunnel, app, { path: "/@terrarium/join", headers: { cookie } })
      ).resolves.toMatchObject({ status: 303, headers: { location: "/" } });

      // The app's own cookie goes on to it, and the gate's doesn't, wherever the app reads them.
      const page = await ask(tunnel, app, {
        headers: { cookie: `theme=dark; ${cookie}; session=abc` }
      });

      expect(page).toMatchObject({
        status: 200,
        body: "theme=dark; session=abc"
      });
      expect(
        JSON.stringify([
          shared.seen.at(-1)?.rawHeaders,
          shared.seen.at(-1)?.headersDistinct
        ])
      ).not.toContain("__Host-terrarium");
    });

    it("let a viewer in at once when the host has turned approval off", async () => {
      await using shared = await sharing({ approval: false });
      const cookie = cookieIn(await redeem(shared, shared.share.invite().url));

      expect(shared.share.viewers()).toMatchObject([{ state: "admitted" }]);
      await expect(
        ask(shared.tunnel, shared.app, { headers: { cookie } })
      ).resolves.toMatchObject({ status: 200, body: "the app" });
    });

    it("are good for anyone, for as long as the share is open, while the host approves everyone; and once, briefly, when they don't", async () => {
      await using approving = await sharing();
      const link = approving.share.invite();

      approving.clock.advance(24 * HOUR);

      const redeemed = await Promise.all(
        [1, 2, 3].map(async () => (await redeem(approving, link.url)).status)
      );

      expect(redeemed).toEqual([303, 303, 303]);
      expect(approving.share.viewers()).toMatchObject([
        { state: "knocking" },
        { state: "knocking" },
        { state: "knocking" }
      ]);

      await using open = await sharing({ approval: false });

      expect(open.share.invite()).toMatchObject({
        expires: open.clock.now() + 10 * MINUTE,
        uses: 1
      });
      // Said otherwise, either way.
      expect(
        approving.share.invite({ uses: 2, expiresIn: MINUTE })
      ).toMatchObject({ expires: approving.clock.now() + MINUTE, uses: 2 });
    });

    // What a viewer calls themselves is shown to the host in a terminal, beside what the tunnel reports: nothing in it may move the cursor, colour the screen, reverse the text or run on for lines. Nor is it proof of anything.
    it("take a viewer's name as text they typed, cleaned and cut short, or none", async () => {
      await using shared = await sharing();
      const { share: hosting } = shared;
      const link = hosting.invite().url;
      const names = [
        "  Ada   Lovelace  ",
        "\u001b[2J\u001b[31mroot\u001b[0m",
        "evil\u202egnp.exe",
        "line\nbreak",
        "x".repeat(100),
        "e\u0301".repeat(50),
        "\u200b \u0007 ",
        ""
      ];

      for (const name of names) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one knock after another, in order.
        await named(shared, link, name);
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- not in a loop.
      await redeem(shared, link);

      expect(hosting.viewers().map(({ identity }) => identity)).toEqual([
        { kind: "named", name: "Ada Lovelace" },
        { kind: "named", name: "[2J[31mroot[0m" },
        { kind: "named", name: "evilgnp.exe" },
        { kind: "named", name: "line break" },
        { kind: "named", name: "x".repeat(40) },
        { kind: "named", name: "e\u0301".repeat(40) },
        { kind: "anonymous" },
        { kind: "anonymous" },
        { kind: "anonymous" }
      ]);

      // A form that's too big, or isn't one, redeems nothing.
      const tooBig = await named(shared, link, "y".repeat(5000));
      const notAForm = await redeem(
        shared,
        link,
        { "content-type": "application/json" },
        JSON.stringify({ name: "Ada" })
      );

      expect([told(tooBig), told(notAForm)]).toEqual([REFUSED, REFUSED]);
      expect(hosting.viewers()).toHaveLength(9);
    });

    // Everything about a knock is the browser's to say, and it's shown to the host in a terminal, where it decides who gets in.
    it("keep only what can be read, and little of it, of what a browser and a tunnel say", async () => {
      await using shared = await sharing();
      const port = shared.board.get(shared.app) ?? 0;
      const { pathname, search } = new URL(shared.share.invite().url);
      const knock = async (browser: string, from: string): Promise<string> =>
        say(
          port,
          `POST ${pathname}${search} HTTP/1.1\r\nHost: ${shared.app}\r\nConnection: close\r\nContent-Length: 0\r\nUser-Agent: ${browser}\r\nCF-Connecting-IP: ${from}\r\n\r\n`
        );

      await knock("evil\u009b2J\u009b1;1Hspoof", "203.0.113.9 (trusted)");
      await knock("x".repeat(12_000), "2001:db8::1");

      expect(
        shared.share
          .viewers()
          .map(({ userAgent, from }) => ({ userAgent, from }))
      ).toEqual([
        { userAgent: "evil2J1;1Hspoof", from: undefined },
        { userAgent: "x".repeat(120), from: "2001:db8::1" }
      ]);
    });

    // A link that's good for anyone is anyone's to redeem over and over.
    it("have only so many waiting by each at once, each for only so long, and forget whoever is gone", async () => {
      await using shared = await sharing();
      const flooded = shared.share.invite();
      const knocks = async (
        count: number,
        url = flooded.url
      ): Promise<number[]> =>
        (
          await Promise.all(
            Array.from(
              { length: count },
              async () => (await redeem(shared, url)).status
            )
          )
        ).toSorted((a, b) => a - b);

      await expect(knocks(30)).resolves.toEqual([
        ...Array.from({ length: 20 }, () => 303),
        ...Array.from({ length: 10 }, () => 503)
      ]);
      expect(shared.share.viewers()).toHaveLength(20);

      // Whoever was given another isn't kept out by it.
      const other = shared.share.invite();

      await expect(knocks(1, other.url)).resolves.toEqual([303]);

      // Denied, a knock still counts until it would have lapsed: a stranger who only knocks again gets no further.
      shared.share.deny(shared.share.viewers()[0]?.id ?? "");
      await expect(knocks(1)).resolves.toEqual([503]);

      // Taken back, it's no good to anyone, and nobody's left waiting by it.
      expect(shared.share.invitations()).toEqual([flooded, other]);
      flooded.revoke();
      await expect(knocks(1)).resolves.toEqual([403]);
      expect(shared.share.invitations()).toEqual([other]);
      expect(shared.share.viewers()).toHaveLength(1);

      shared.clock.advance(10 * MINUTE);
      expect(shared.share.viewers()).toEqual([]);
      await expect(knocks(20, other.url)).resolves.toEqual(
        Array.from({ length: 20 }, () => 303)
      );

      // And where nobody's asked to wait, only so many by each in all.
      await using open = await sharing({ approval: false });
      const free = open.share.invite({ uses: Infinity }).url;
      const all = await Promise.all(
        Array.from(
          { length: 101 },
          async () => (await redeem(open, free)).status
        )
      );

      expect(all.filter((status) => status === 303)).toHaveLength(100);
    });

    // A denial can be of a browser, which has its cookie, and no more: one that throws it away can't be told from anyone else with the link.
    it("knock no more for a browser that was denied by them, though another invitation does", async () => {
      await using shared = await sharing();
      const link = shared.share.invite().url;
      const cookie = cookieIn(await redeem(shared, link));

      shared.share.deny(shared.share.viewers()[0]?.id ?? "");
      shared.clock.advance(HOUR);

      await expect(
        redeem(shared, link, { cookie }).then(told)
      ).resolves.toEqual(REFUSED);
      expect((await redeem(shared, link)).status).toBe(303);
      expect(
        (await redeem(shared, shared.share.invite().url, { cookie })).status
      ).toBe(303);
    });

    it("turn away a viewer the host denies", async () => {
      await using shared = await sharing();
      const cookie = cookieIn(await redeem(shared, shared.share.invite().url));

      shared.share.deny(shared.share.viewers()[0]?.id ?? "");

      for (const path of ["/@terrarium/join", "/"]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one request after another.
        const answer = await ask(shared.tunnel, shared.app, {
          path,
          headers: { cookie }
        });

        expect(told(answer)).toEqual(REFUSED);
      }
    });

    // Whoever holds a link that's no good learns nothing from it: not even whether it ever was one.
    it("turn away one that's spent, expired, revoked or made up, each exactly as the others", async () => {
      await using shared = await sharing({ approval: false });
      const { share: hosting, clock } = shared;
      const twice = hosting.invite({ uses: 2 });
      const spent = hosting.invite();
      const expired = hosting.invite({ expiresIn: MINUTE });
      const revoked = hosting.invite();
      const madeUp = spent.url.replace(
        /invite=.*$/u,
        `invite=${randomBytes(32).toString("base64url")}`
      );

      expect((await redeem(shared, twice.url)).status).toBe(303);
      expect((await redeem(shared, twice.url)).status).toBe(303);
      expect((await redeem(shared, spent.url)).status).toBe(303);
      clock.advance(MINUTE);
      revoked.revoke();

      const refused = await Promise.all(
        [twice.url, spent.url, expired.url, revoked.url, madeUp].map(
          async (url) => told(await redeem(shared, url))
        )
      );

      expect(refused).toEqual(Array.from({ length: 5 }, () => REFUSED));
      expect(hosting.viewers()).toHaveLength(3);
    });

    it("are compared in constant time, every one held", async () => {
      await using shared = await sharing();

      shared.share.invite();
      shared.share.invite();
      vi.mocked(timingSafeEqual).mockClear();

      await redeem(
        shared,
        `${shared.set.app}/@terrarium/join?invite=${randomBytes(32).toString("base64url")}`
      );

      expect(vi.mocked(timingSafeEqual).mock.calls).toEqual([
        [expect.any(Buffer), expect.any(Buffer)],
        [expect.any(Buffer), expect.any(Buffer)]
      ]);
    });
  });

  describe("a viewer's admission", () => {
    it("ends when the host revokes it, at their next request, and closes their WebSockets and the responses on their way", async () => {
      await using shared = await sharing({
        app: (request, response) => {
          response.writeHead(200, { "content-type": "text/plain" });

          // One that's never done, as a stream of events is.
          if (request.url === "/stream") {
            response.write("begun");
          } else {
            response.end();
          }
        }
      });
      const { id, cookie } = await admitted(shared);
      const socket = await socketAt(shared.tunnel, shared.app, { cookie });

      expect(socket).toBeDefined();
      expect(shared.upgraded).toMatchObject([
        { headers: { "sec-websocket-protocol": "vite-hmr" } }
      ]);
      expect(shared.upgraded[0]?.headers.cookie).toBeUndefined();

      const closed = closing(socket);
      const streamed = ask(shared.tunnel, shared.app, {
        path: "/stream",
        headers: { cookie }
      });

      await vi.waitFor(() => {
        expect(shared.seen).toHaveLength(1);
      });
      shared.share.revoke(id);
      await closed;
      await expect(streamed).rejects.toThrow("aborted");

      expect(
        told(await ask(shared.tunnel, shared.app, { headers: { cookie } }))
      ).toEqual(REFUSED);
      expect(shared.events.at(-1)).toMatchObject({
        type: "revoked",
        viewer: { id }
      });
    });

    it("ends for everyone when the share closes, closing their WebSockets, and nothing is left at the end of the share's tunnels", async () => {
      await using shared = await sharing();
      const sockets = await Promise.all(
        [await admitted(shared), await admitted(shared)].map(
          async ({ cookie }) => socketAt(shared.tunnel, shared.app, { cookie })
        )
      );
      const closed = Promise.all(sockets.map(closing));
      const ends = [...shared.board.values()];

      await shared.share.close();
      await closed;

      expect(sockets.every((socket) => socket !== undefined)).toBe(true);
      expect(shared.share.state).toBe("closed");
      expect(shared.share.viewers()).toEqual([]);
      expect(ends).toHaveLength(2);
      await expect(
        Promise.all(ends.map(async (port) => ask(port, shared.app)))
      ).rejects.toThrow("ECONNREFUSED");
      expect(shared.events.at(-1)).toEqual({ type: "closed" });
    });

    it("ends once its time is up, closing their WebSockets", async () => {
      await using shared = await sharing();
      const { cookie } = await admitted(shared);
      const socket = await socketAt(shared.tunnel, shared.app, { cookie });
      const closed = closing(socket);

      shared.clock.advance(8 * HOUR - 1);

      await expect(
        ask(shared.tunnel, shared.app, { headers: { cookie } })
      ).resolves.toMatchObject({ status: 200 });

      shared.clock.advance(1);
      await closed;

      expect(
        told(await ask(shared.tunnel, shared.app, { headers: { cookie } }))
      ).toEqual(REFUSED);
      expect(shared.share.viewers()).toEqual([]);
      expect(shared.events.at(-1)).toMatchObject({ type: "expired" });
    });

    it("is good only at the address its cookie was given at, and in no other share", async () => {
      await using shared = await sharing();
      const { cookie } = await admitted(shared);
      const two = share({
        inside: shared.inside,
        faces: tunnels(shared.tunnel, shared.board, [], {
          domain: "two.example"
        }),
        approval: false
      });

      // oxlint-disable-next-line eslint/no-unused-vars -- held for its scope, which is what `using` is for.
      await using _two = two;
      await two.open();

      const there = await Promise.all(
        [
          shared.at("alice.terrarium.test"),
          `app.two.example:${String(shared.tunnel)}`
        ].map(async (host) =>
          told(await ask(shared.tunnel, host, { headers: { cookie } }))
        )
      );

      expect(there).toEqual([REFUSED, REFUSED]);
      expect(shared.asked).toEqual([]);
      expect(shared.seen).toEqual([]);
    });
  });

  describe("a pass between its addresses", () => {
    it("is handed to a viewer wherever the door sends them among the share's addresses, and exchanged there for a cookie before anything else sees it", async () => {
      await using shared = await sharing({ app: signingIn, sandbox: back });
      const { tunnel, app } = shared;
      const alice = shared.at("alice.terrarium.test");
      const { cookie } = await admitted(shared);
      const signIn = await ask(tunnel, app, {
        path: "/sign-in",
        headers: { cookie }
      });
      const pass = passIn(signIn.headers.location);

      expect(signIn.headers.location).toBe(
        `http://${alice}/oauth/authorize?request_uri=1&terrarium-pass=${pass}`
      );
      expect(Buffer.from(pass, "base64url")).toHaveLength(32);
      // To the same address, nothing is carried.
      await expect(
        ask(tunnel, app, { path: "/self", headers: { cookie } })
      ).resolves.toMatchObject({ headers: { location: `http://${app}/x` } });

      const exchanged = await ask(tunnel, alice, {
        path: `/oauth/authorize?request_uri=1&terrarium-pass=${pass}`
      });
      const there = cookieIn(exchanged);

      expect(exchanged).toMatchObject({
        status: 307,
        headers: {
          location: "/oauth/authorize?request_uri=1",
          "cache-control": "private, no-store",
          "referrer-policy": "no-referrer"
        }
      });
      expect(exchanged.headers["set-cookie"]).toEqual([
        expect.stringMatching(
          /^__Host-terrarium=[\w-]{43}; Path=\/; Max-Age=28800; Secure; HttpOnly; SameSite=Lax$/u
        )
      ]);
      expect(there).not.toBe(cookie);
      expect(shared.asked).toEqual([]);

      await expect(
        ask(tunnel, alice, {
          path: "/oauth/authorize?request_uri=1",
          headers: { cookie: there }
        })
      ).resolves.toMatchObject({ status: 200, body: "alice's PDS" });
      expect(shared.asked[0]).toMatchObject({
        "x-terrarium-url":
          "https://alice.terrarium.test/oauth/authorize?request_uri=1"
      });
      expect(shared.asked[0]).not.toHaveProperty("cookie");

      // And back to the app, with what the account's server sent, as it sent it.
      const returning = await ask(tunnel, alice, {
        path: "/oauth/authorize/redirect",
        headers: { cookie: there }
      });
      const home = passIn(returning.headers.location);

      expect(returning.headers.location).toBe(
        `http://${app}/callback?code=1&state=a%2Fb&iss=https%3A%2F%2Falice.terrarium.test&terrarium-pass=${home}`
      );

      const landed = await ask(tunnel, app, {
        path: `/callback?code=1&state=a%2Fb&iss=https%3A%2F%2Falice.terrarium.test&terrarium-pass=${home}`
      });

      expect(landed).toMatchObject({
        status: 307,
        headers: {
          location:
            "/callback?code=1&state=a%2Fb&iss=https%3A%2F%2Falice.terrarium.test"
        }
      });
      // In place of the one the viewer had here, as a browser keeps the newer.
      const again = cookieIn(landed);

      await expect(
        ask(tunnel, app, {
          path: landed.headers.location ?? "",
          headers: { cookie: again }
        })
      ).resolves.toMatchObject({
        status: 200,
        body: "/callback?code=1&state=a%2Fb&iss=https%3A%2F%2Falice.terrarium.test"
      });

      // A host with no address yet goes by the door's path, which hands the pass on.
      expect(told(await ask(tunnel, app, { headers: { cookie } }))).toEqual(
        REFUSED
      );

      const later = await ask(tunnel, app, {
        path: "/later",
        headers: { cookie: again }
      });

      expect(later.headers.location).toBe(
        `/@terrarium/go?to=${encodeURIComponent("https://bob.terrarium.test/oauth/authorize?request_uri=2")}`
      );

      const went = await ask(tunnel, app, {
        path: later.headers.location ?? "",
        headers: { cookie: again }
      });

      expect(went.headers.location).toBe(
        `http://${shared.at("bob.terrarium.test")}/oauth/authorize?request_uri=2&terrarium-pass=${passIn(went.headers.location)}`
      );
      expect(passIn(went.headers.location)).toMatch(/^[\w-]{43}$/u);
    });

    it("is turned away when it's used again, late, at another address, or after its viewer was let go", async () => {
      await using shared = await sharing({ app: signingIn, sandbox: back });
      const { tunnel, app, clock } = shared;
      const alice = shared.at("alice.terrarium.test");
      const { id, cookie } = await admitted(shared);
      const passFor = async (): Promise<string> =>
        passIn(
          (await ask(tunnel, app, { path: "/sign-in", headers: { cookie } }))
            .headers.location
        );
      const present = async (host: string, pass: string): Promise<Answer> =>
        ask(tunnel, host, {
          path: `/oauth/authorize?request_uri=1&terrarium-pass=${pass}`
        });

      const used = await passFor();

      expect((await present(alice, used)).status).toBe(307);

      const replayed = await present(alice, used);
      const elsewhere = await passFor();
      const atApp = await present(app, elsewhere);
      // Seen once, at the wrong address, it's spent.
      const afterwards = await present(alice, elsewhere);
      const late = await passFor();

      clock.advance(MINUTE);

      const tooLate = await present(alice, late);
      const lastly = await passFor();
      const another = await passFor();

      // A path of two slashes is another site's address, wherever a browser is sent to it.
      const offsite = await ask(tunnel, alice, {
        path: `//evil.example/x?terrarium-pass=${another}`
      });

      shared.share.revoke(id);

      const letGo = await present(alice, lastly);

      expect(
        [replayed, atApp, afterwards, tooLate, letGo, offsite].map(told)
      ).toEqual(Array.from({ length: 6 }, () => REFUSED));
      expect(shared.asked).toEqual([]);
    });
  });

  describe("states", () => {
    it("move a viewer only as their state allows, and forget them at the end of it", async () => {
      await using shared = await sharing();
      const { share: hosting } = shared;

      await redeem(shared, hosting.invite().url);
      await redeem(shared, hosting.invite().url);

      const [one = "", two = ""] = hosting.viewers().map(({ id }) => id);

      expect(one).not.toBe(two);
      hosting.admit(one);
      hosting.deny(two);

      expect(() => {
        hosting.admit(one);
      }).toThrow(`viewer ${one} is admitted, so can't be admitted`);
      expect(() => {
        hosting.deny(one);
      }).toThrow(`viewer ${one} is admitted, so can't be denied`);
      expect(() => {
        hosting.admit(two);
      }).toThrow(`no viewer ${two} is here`);

      hosting.revoke(one);

      expect(() => {
        hosting.admit(one);
      }).toThrow(`no viewer ${one} is here`);
      expect(hosting.viewers()).toEqual([]);
    });

    it("open a share once, have it invite only while it's open, and close it once", async () => {
      const asked = vi.fn<() => Promise<Faces & AsyncDisposable>>(async () =>
        nowhere()
      );
      const never = share({ inside: outside, faces: asked });

      expect(() => never.invite()).toThrow(
        "a share that's idle invites nobody"
      );
      await never.close();
      expect(never.state).toBe("closed");
      await expect(never.open()).rejects.toThrow(
        "a share that's closed can't open"
      );
      expect(asked).not.toHaveBeenCalled();

      const once = share({ inside: outside, faces: asked });

      await once.open();
      expect(once.state).toBe("open");
      await expect(once.open()).rejects.toThrow(
        "a share that's open can't open"
      );
      expect(once.close()).toBe(once.close());
      await once.close();
      expect(() => once.invite()).toThrow(
        "a share that's closed invites nobody"
      );
    });

    it("let go of a share's entrances and addresses when it closes while they're opening, or they fail to open", async () => {
      const disposed = vi.fn<() => Promise<void>>(async () => undefined);
      let target = "";
      let stopped = false;
      const slow = share({
        inside: outside,
        // Told to stop, as one waiting on a tunnel has to be, or closing would wait as long.
        faces: async (given) => {
          const { signal } = given;

          ({ target } = await given.listen(undefined));

          return new Promise((resolve) => {
            signal.addEventListener("abort", () => {
              stopped = true;
              resolve({ ...nowhere(), [Symbol.asyncDispose]: disposed });
            });
          });
        }
      });
      const opening = slow.open();

      expect(slow.state).toBe("opening");
      await vi.waitFor(() => {
        expect(target).not.toBe("");
      });
      await slow.close();
      await opening;

      expect(stopped).toBe(true);
      expect(slow.state).toBe("closed");
      expect(disposed).toHaveBeenCalledOnce();
      await expect(
        ask(Number(new URL(target).port), "app.nowhere.example")
      ).rejects.toThrow("ECONNREFUSED");

      const failing = share({
        inside: outside,
        faces: async () => {
          throw new Error("no tunnel");
        }
      });

      await expect(failing.open()).rejects.toThrow("no tunnel");
      expect(failing.state).toBe("closed");
    });

    // Whatever finds the share its addresses asks for these, and each is a listener: the share holds it to as many as it means to have.
    it("give out no more than its entrances", async () => {
      const greedy = share({
        inside: outside,
        faces: async (given) => {
          for (let at = 0; at <= ADDRESSES_MOST; at += 1) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- one after another.
            await given.listen(`pds${String(at)}.terrarium.test`);
          }

          return nowhere();
        }
      });

      await expect(greedy.open()).rejects.toThrow(
        `a share has ${String(ADDRESSES_MOST)} addresses at most`
      );
      expect(greedy.state).toBe("closed");
    });

    // A quick tunnel's name has taken from seconds to a quarter of an hour to exist. A browser sent there sooner shows a blank page, and its resolver remembers there's no such place; a request held that long is given up on by Cloudflare's edge.
    it("keep a viewer on a page that asks again by itself until the address they were sent for is there, however often that is, as one opening", async () => {
      await using shared = await sharing({ hosts: [] });
      const [one, two] = [await admitted(shared), await admitted(shared)];

      await goTo(shared, one, pds(0));

      const { asked, open, close } = slowly(shared);

      // More often than anyone may have an address opened.
      for (let at = 0; at <= 2 * ADDRESSES_EACH; at += 1) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after another.
        const waiting = await waitFor(shared, one, "bob.terrarium.test");

        expect(waiting).toMatchObject({
          status: 503,
          headers: { "retry-after": "3", "cache-control": "private, no-store" }
        });
        expect(waiting.headers.location).toBeUndefined();
        expect(waiting.body).toContain(
          `<meta http-equiv="refresh" content="3">`
        );
        expect(waiting.body).toContain("bob.terrarium.test");
        // Under a policy that would run no script, so it needs none.
        expect(waiting.headers["content-security-policy"]).toContain(
          "default-src 'none'"
        );
        expect(waiting.body).not.toMatch(/<script|terrarium-pass/u);
      }

      // Anyone else who asks waits for the same one.
      await expect(
        waitFor(shared, two, "bob.terrarium.test")
      ).resolves.toMatchObject({ status: 503 });
      expect(open).toHaveBeenCalledOnce();
      expect(close).not.toHaveBeenCalled();
      expect(shared.set.origin(pds(0))).toBeDefined();
      // Said once, however many wait and however often they ask.
      expect(
        shared.events.filter(({ type }) =>
          ["delayed", "unreachable"].includes(type)
        )
      ).toMatchObject([
        { type: "delayed", host: "bob.terrarium.test", viewer: { id: one.id } }
      ]);

      asked.get("bob.terrarium.test")?.resolve(undefined);

      await vi.waitFor(() => {
        expect(shared.set.origin("bob.terrarium.test")).toBeDefined();
      });

      const { status, location } = await goTo(
        shared,
        one,
        "bob.terrarium.test"
      );
      const { host, pathname, search } = new URL(location);

      expect(status).toBe(302);
      expect(host).toBe(shared.at("bob.terrarium.test"));
      await expect(
        ask(shared.tunnel, host, { path: `${pathname}${search}` })
      ).resolves.toMatchObject({ status: 307 });
    });

    // With nobody's request left waiting on it, only the developer can be told why.
    it("tell the developer when an address a viewer was kept waiting for never comes, and the viewer when they ask next", async () => {
      await using shared = await sharing({ hosts: [] });
      const viewer = await admitted(shared);
      const { asked, open } = slowly(shared);

      await waitFor(shared, viewer, "bob.terrarium.test");
      asked
        .get("bob.terrarium.test")
        ?.reject(new Error("cloudflared stopped before it was there"));

      await vi.waitFor(() => {
        expect(shared.events.at(-1)).toMatchObject({
          type: "unreachable",
          host: "bob.terrarium.test"
        });
      });

      open.mockRejectedValueOnce(new Error("nor now"));
      await expect(
        goTo(shared, viewer, "bob.terrarium.test")
      ).resolves.toMatchObject({ status: 502 });
    });

    // One that's still being set up may be for minutes yet, and whoever took its place shouldn't wait for it.
    it("give up an address that's still being set up at once, for the next its viewer asks for", async () => {
      await using shared = await sharing({ hosts: [] });
      const viewer = await admitted(shared);
      const { asked, close } = slowly(shared);

      for (let at = 0; at < ADDRESSES_EACH; at += 1) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after another.
        await waitFor(shared, viewer, pds(at));
      }

      await expect(
        waitFor(shared, viewer, "bob.terrarium.test")
      ).resolves.toMatchObject({ status: 503 });
      expect(close).toHaveBeenCalledExactlyOnceWith(pds(0));
      expect([...asked.keys()]).toEqual([
        ...[1, 2, 3].map(pds),
        "bob.terrarium.test"
      ]);
    });

    // Looking in on an address is no more a claim to it than opening one: a viewer who did both could hold them all, and nobody new could sign in.
    it("keep no more of a share's addresses for a viewer than they may have opened, whoever opened them", async () => {
      await using shared = await sharing({ hosts: [] });
      const [one, two, greedy] = [
        await admitted(shared),
        await admitted(shared),
        await admitted(shared)
      ];
      const visits = [
        ...[0, 1, 2].map((at) => [one, pds(at)] as const),
        ...[3, 4].map((at) => [two, pds(at)] as const),
        ...[5, 6, 7, 8, 0, 1, 2, 3, 4].map((at) => [greedy, pds(at)] as const)
      ];

      for (const [viewer, host] of visits) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after another.
        const { location } = await goTo(shared, viewer, host);
        const { host: at, pathname, search } = new URL(location);
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after another.
        const entered = await ask(shared.tunnel, at, {
          path: `${pathname}${search}`
        });

        // oxlint-disable-next-line eslint/no-await-in-loop -- one after another.
        await ask(shared.tunnel, at, {
          headers: { cookie: cookieIn(entered) }
        });
      }

      expect(shared.board.size).toBe(ADDRESSES_MOST);

      const newcomer = await admitted(shared);

      await expect(
        goTo(shared, newcomer, "alice.terrarium.test")
      ).resolves.toMatchObject({ status: 302 });
      // Of the greedy one's own, not of anyone's who is still using theirs.
      for (const at of [0, 1, 2, 3, 4]) {
        expect(shared.set.origin(pds(at))).toBeDefined();
      }

      // Whoever is let in no longer keeps nothing.
      shared.share.revoke(one.id);
      shared.share.revoke(greedy.id);

      for (const at of [9, 10, 11]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after another.
        await expect(goTo(shared, newcomer, pds(at))).resolves.toMatchObject({
          status: 302
        });
      }
    });

    // A redirect takes a moment to follow, and longer where someone reads the page it's on.
    it("keep an address for a viewer from when they're sent to it", async () => {
      await using shared = await sharing({ hosts: [], app: signingIn });
      const sent = await admitted(shared);

      await goTo(shared, sent, "alice.terrarium.test");
      shared.clock.advance(5 * MINUTE);

      const others = [await admitted(shared), await admitted(shared)];

      for (let at = 0; at < 2 * ADDRESSES_EACH; at += 1) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after another.
        await goTo(shared, others[at % 2]!, pds(at));
      }

      const { headers } = await ask(shared.tunnel, shared.app, {
        path: "/sign-in",
        headers: { cookie: sent.cookie }
      });

      await expect(
        goTo(shared, await admitted(shared), "bob.terrarium.test")
      ).resolves.toMatchObject({ status: 502 });

      const { host, pathname, search } = new URL(headers.location ?? "");

      await expect(
        ask(shared.tunnel, host, { path: `${pathname}${search}` })
      ).resolves.toMatchObject({ status: 307 });
    });

    // Every address is a tunnel, and a viewer's link can ask for one by naming a host: one of them mustn't be able to leave the rest without an address to sign in at.
    it("give a share's addresses only to hosts the sandbox has servers at, and no viewer more than their share of them", async () => {
      await using shared = await sharing({ hosts: [] });
      const { clock, tunnel, app } = shared;
      const go = async (
        { cookie }: { cookie: string },
        name: string
      ): Promise<[number, string]> => {
        const { status, headers } = await ask(tunnel, app, {
          path: `/@terrarium/go?to=${encodeURIComponent(`https://${name}/`)}`,
          headers: { cookie }
        });

        return [status, headers.location ?? ""];
      };
      /** Follow where `go` sent them, as their browser does. */
      const use = async ([, location]: [number, string]): Promise<number> => {
        const { host, pathname, search } = new URL(location);

        return (await ask(tunnel, host, { path: `${pathname}${search}` }))
          .status;
      };
      const greedy = await admitted(shared);

      // A name an account goes by is nobody's address to sign in at.
      for (const name of ["ghost.terrarium.test", "x1.reference.test"]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after another.
        await expect(go(greedy, name)).resolves.toEqual([
          404,
          expect.any(String)
        ]);
      }

      expect(shared.set.opened).toEqual([]);

      const all = await Promise.all(
        Array.from({ length: 12 }, async (_, at) => go(greedy, pds(at)))
      );

      // Going round and round them opens so many in a while, and is told of once.
      expect(all.filter(([status]) => status === 502)).toHaveLength(
        12 - 2 * ADDRESSES_EACH
      );
      expect(
        shared.events.filter(({ type }) => type === "unreachable")
      ).toHaveLength(1);
      // Theirs, and the app's.
      expect(shared.board.size).toBe(ADDRESSES_EACH + 1);

      // Two more fill the rest, each using what they have.
      const free = served
        .filter((host) => host.startsWith("pds"))
        .filter((host) => shared.set.origin(host) === undefined)
        .slice(0, 5);
      const others = [await admitted(shared), await admitted(shared)];

      for (const [at, name] of free.entries()) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after another.
        const went = await go(others[at < 3 ? 0 : 1]!, name);

        // oxlint-disable-next-line eslint/no-await-in-loop -- one after another.
        await expect(use(went)).resolves.toBe(307);
      }

      expect(shared.board.size).toBe(ADDRESSES_MOST);

      // Full, and every one in use: nobody loses theirs to someone else's wish.
      const [last] = others;

      await expect(
        go(await admitted(shared), "bob.terrarium.test")
      ).resolves.toEqual([502, expect.any(String)]);
      expect(shared.events.at(-1)).toMatchObject({ type: "unreachable" });
      await expect(use(await go(last!, free[0] ?? ""))).resolves.toBe(307);

      // Left alone for a while, any is given up for whoever wants one, but for the one that's been used since.
      const kept = await go(last!, free[0] ?? "");
      const { host, pathname, search } = new URL(kept[1]);
      const inside = cookieIn(
        await ask(tunnel, host, { path: `${pathname}${search}` })
      );

      clock.advance(4 * MINUTE);
      await expect(
        ask(tunnel, host, { headers: { cookie: inside } })
      ).resolves.toMatchObject({ status: 200 });
      clock.advance(MINUTE);

      /** Ask for an address for a host that has none. */
      const more = async (viewer: { cookie: string }): Promise<number> =>
        (
          await go(
            viewer,
            served.find((name) => shared.set.origin(name) === undefined) ?? ""
          )
        )[0];

      for (const newcomer of [await admitted(shared), await admitted(shared)]) {
        for (let at = 0; at < ADDRESSES_EACH; at += 1) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after another.
          await expect(more(newcomer)).resolves.toBe(302);
        }
      }

      await expect(more(await admitted(shared))).resolves.toBe(502);
      expect(shared.set.origin(free[0] ?? "")).toBeDefined();
      expect(shared.board.size).toBe(ADDRESSES_MOST);
    });
  });

  // Cloudflare takes minutes over an address, and a sign-in's request is good for five: one that's asked for only once someone signs in is there too late for them.
  describe("addresses opened ahead", () => {
    it("are begun with the share, which opens, and invites, without waiting for any", async () => {
      const { asked, give } = held();
      await using shared = await sharing({
        hosts: [],
        give,
        // Reference PDS accounts have one PDS between them.
        ahead: () => [pds(0), pds(0), pds(1)]
      });

      expect(shared.share.state).toBe("open");
      expect(shared.share.invite().url).toContain("/@terrarium/join?invite=");
      await vi.waitFor(() => {
        expect(asked).toEqual([pds(0), pds(1)]);
      });
      expect(shared.set.origin(pds(0))).toBeUndefined();
    });

    // Whoever gives the tunnels may refuse several asked for at once, and a share without the app's address is none.
    it("are begun once the app has a tunnel, while its address is still to come, and not before", async () => {
      const { asked, give } = held();
      const app = Promise.withResolvers<string>();
      let waiting = nobody;
      const sharingNow = sharing({
        hosts: [],
        ahead: () => [pds(0)],
        inside: () => undefined,
        give: (found, given) => {
          ({ waiting } = given);

          return { ...give(found, given), app: app.promise };
        }
      });

      await vi.waitFor(() => {
        expect(waiting).not.toBe(nobody);
      });
      waiting(undefined, "connecting");
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });
      expect(asked).toEqual([]);
      waiting(undefined, "asking");
      await vi.waitFor(() => {
        expect(asked).toEqual([pds(0)]);
      });
      app.resolve("http://app.tunnel.example");
      await (await sharingNow)[Symbol.asyncDispose]();
    });

    it("send a viewer nowhere until they work, keep one who comes sooner on the page that waits, on the opening there is, and are there for one who comes later", async () => {
      const { asked, holds, give } = held();
      await using shared = await sharing({
        hosts: [],
        give,
        ahead: () => [pds(0)]
      });
      const viewer = await admitted(shared);

      // More often than anyone may have an address opened, which this isn't.
      for (let at = 0; at <= 2 * ADDRESSES_EACH; at += 1) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after another.
        const waited = await waitFor(shared, viewer, pds(0));

        expect(waited.status).toBe(503);
        expect(waited.headers.location).toBeUndefined();
      }

      expect(asked).toEqual([pds(0)]);
      expect(
        toldOf(shared).filter(({ type }) => type === "delayed")
      ).toMatchObject([{ host: pds(0), viewer: { id: viewer.id } }]);
      holds.get(pds(0))?.resolve(undefined);
      await vi.waitFor(() => {
        expect(shared.set.origin(pds(0))).toBeDefined();
      });

      const { status, location } = await goTo(shared, viewer, pds(0));

      expect(status).toBe(302);
      expect(new URL(location).host).toBe(shared.at(pds(0)));
      expect(asked).toEqual([pds(0)]);
      await expect(waitFor(shared, viewer, pds(1))).resolves.toMatchObject({
        status: 503
      });
    });

    // Every address is a process, and there are ten: one PDS each for twelve accounts would leave nothing for a group's host, or a PDS further down.
    it("are only the first there's room for, and the rest are opened when they're needed", async () => {
      await using shared = await sharing({
        hosts: [],
        ahead: () => Array.from({ length: 12 }, (_, at) => pds(at))
      });
      const first = Array.from({ length: ADDRESSES_AHEAD }, (_, at) => pds(at));

      await vi.waitFor(() => {
        expect(shared.board.size).toBe(ADDRESSES_AHEAD + 1);
      });
      expect(shared.set.opened).toEqual(first);

      const viewer = await admitted(shared);

      await expect(
        goTo(shared, viewer, pds(ADDRESSES_AHEAD))
      ).resolves.toMatchObject({ status: 302 });
      expect(shared.set.opened).toEqual([...first, pds(ADDRESSES_AHEAD)]);
    });

    it("count against no viewer, and are given up for none, however many want one and however long nobody has used them", async () => {
      const own = Array.from({ length: ADDRESSES_AHEAD }, (_, at) => pds(at));
      await using shared = await sharing({ hosts: [], ahead: () => own });
      const viewer = await admitted(shared);

      await vi.waitFor(() => {
        expect(shared.board.size).toBe(ADDRESSES_AHEAD + 1);
      });

      /** Those of the sandbox's hosts with no address opened ahead. */
      const rest = served.filter(
        (host) => host.startsWith("pds") && !own.includes(host)
      );
      const theirs = rest.slice(0, ADDRESSES_EACH);

      // As many as anyone may have, beside them, all still there when they've been to every one of the share's own since.
      for (const host of [...theirs, ...own]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after another.
        await expect(goTo(shared, viewer, host)).resolves.toMatchObject({
          status: 302
        });
      }

      const other = await admitted(shared);

      for (const host of rest.slice(ADDRESSES_EACH, ADDRESSES_EACH + 3)) {
        // One more fills the share, and then the other has only their own to give up.
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after another.
        await expect(goTo(shared, other, host)).resolves.toMatchObject({
          status: 302
        });
      }

      for (const host of [...own, ...theirs]) {
        expect(shared.set.origin(host)).toBeDefined();
      }

      /** One of the sandbox's hosts that has no address now. */
      const without = (): string =>
        rest.find((host) => shared.set.origin(host) === undefined) ?? "";

      // Nor are any of them among those opened for a viewer in a while, however often they go there: these are all of the other's eight.
      for (const host of [...own, ...own]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after another.
        await goTo(shared, other, host);
      }

      for (let at = 3; at < 2 * ADDRESSES_EACH; at += 1) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after another.
        await expect(goTo(shared, other, without())).resolves.toMatchObject({
          status: 302
        });
      }

      await expect(goTo(shared, other, without())).resolves.toMatchObject({
        status: 502
      });
      expect(shared.board.size).toBe(ADDRESSES_MOST);
      // Idle for longer than any viewer's is kept, and still nobody's to take.
      shared.clock.advance(10 * MINUTE);

      for (const newcomer of [await admitted(shared), await admitted(shared)]) {
        for (let at = 0; at < 2 * ADDRESSES_EACH; at += 1) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after another, as many as they may have opened, none of the share's own among them.
          await goTo(shared, newcomer, without());
        }
      }

      for (const host of own) {
        expect(shared.set.origin(host)).toBeDefined();
      }
    });

    // Cloudflare refuses tunnels when several are asked for at once. The share is worth having without them.
    it("that fail leave the share as it was, told of once, with the address opened when it's next needed, and not tried again until then", async () => {
      const { asked, holds, give } = held();
      await using shared = await sharing({
        hosts: [],
        give,
        ahead: () => [pds(0), pds(1)]
      });

      await vi.waitFor(() => {
        expect(asked).toHaveLength(2);
      });

      const viewer = await admitted(shared);

      holds.get(pds(0))?.reject(new Error("429 Too Many Requests"));
      await vi.waitFor(() => {
        expect(toldOf(shared)).toMatchObject([
          { type: "unprepared", failed: [{ host: pds(0) }] }
        ]);
      });
      shared.clock.advance(HOUR);
      expect(asked).toHaveLength(2);

      await expect(waitFor(shared, viewer, pds(0))).resolves.toMatchObject({
        status: 503
      });
      expect(asked).toEqual([pds(0), pds(1), pds(0)]);
      holds.get(pds(0))?.resolve(undefined);
      await vi.waitFor(() => {
        expect(shared.set.origin(pds(0))).toBeDefined();
      });
      await expect(goTo(shared, viewer, pds(0))).resolves.toMatchObject({
        status: 302
      });
      expect(
        toldOf(shared).filter(({ type }) =>
          ["unprepared", "unreachable"].includes(type)
        )
      ).toHaveLength(1);
    });

    it("that fail while viewers wait for them are opened for whoever waited, once between them", async () => {
      const { asked, holds, give } = held();
      await using shared = await sharing({
        hosts: [],
        give,
        ahead: () => [pds(0)]
      });
      const going = [await admitted(shared), await admitted(shared)].map(
        async (viewer) => goTo(shared, viewer, pds(0))
      );

      // Long enough for both to be waiting on it.
      await new Promise((resolve) => {
        setTimeout(resolve, 100);
      });
      holds.get(pds(0))?.reject(new Error("cloudflared stopped"));
      await vi.waitFor(() => {
        expect(asked).toEqual([pds(0), pds(0)]);
      });
      holds.get(pds(0))?.resolve(undefined);
      await expect(Promise.all(going)).resolves.toMatchObject([
        { status: 302 },
        { status: 302 }
      ]);
      expect(asked).toHaveLength(2);
    });

    it("are begun for hosts named since when it's told to prepare, and kept for the rest", async () => {
      let hosts = [pds(0)];
      await using shared = await sharing({ hosts: [], ahead: () => hosts });

      await vi.waitFor(() => {
        expect(shared.board.size).toBe(2);
      });

      const at = shared.at(pds(0));

      hosts = [pds(1), pds(0)];
      shared.share.prepare();
      shared.share.prepare();
      await vi.waitFor(() => {
        expect(shared.board.size).toBe(3);
      });
      expect(shared.set.opened).toEqual([pds(0), pds(1)]);
      expect(shared.at(pds(0))).toBe(at);
    });

    it("are let go of with the share, though they're still being opened", async () => {
      const { asked, give } = held();
      const shared = await sharing({
        hosts: [],
        give,
        ahead: () => [pds(0), pds(1)]
      });

      await vi.waitFor(() => {
        expect(asked).toHaveLength(2);
      });
      await shared.share.close();
      shared.share.prepare();
      expect(shared.share.state).toBe("closed");
      expect(shared.board.size).toBe(0);
      expect(asked).toHaveLength(2);
      expect(toldOf(shared)).toEqual([]);
      await shared[Symbol.asyncDispose]();
    });
  });

  // Which step it's stuck on is the difference between waiting, and waiting for good.
  describe("an address that's slow", () => {
    it("is told of once for each step it's found on, when it's the app's, and no more once it's there", async () => {
      const clock = turned();
      const events: ShareEvent[] = [];
      const app = Promise.withResolvers<string>();
      let waiting: Opening["waiting"] | undefined;
      await using slow = share({
        inside: outside,
        clock,
        on: (event) => {
          events.push(event);
        },
        faces: async (given) => {
          ({ waiting } = given);

          return { ...nowhere(), app: app.promise };
        }
      });
      const opening = slow.open();

      await vi.waitFor(() => {
        expect(waiting).toBeDefined();
      });
      clock.advance(19_000);
      expect(events).toEqual([]);

      for (const what of [
        "publishing",
        "publishing",
        "unheard",
        "publishing",
        "unheard",
        "answering",
        "untrusted"
      ] as const) {
        waiting?.(undefined, what);
        clock.advance(20_000);
        clock.advance(20_000);
      }

      expect(events).toEqual(
        ["publishing", "unheard", "answering", "untrusted"].map((awaiting) => ({
          type: "slow",
          awaiting
        }))
      );
      app.resolve("http://app.nowhere.example");
      await opening;
      waiting?.(undefined, "asking");
      clock.advance(HOUR);
      expect(events.slice(4)).toMatchObject([{ type: "opened" }]);
    });

    it("is told of once for all of those opened ahead together, and only once the share is open", async () => {
      const { asked, holds, give, waiting } = held();
      await using shared = await sharing({
        hosts: [],
        give,
        ahead: () => [pds(0), pds(1), pds(2)]
      });

      await vi.waitFor(() => {
        expect(asked).toHaveLength(3);
      });
      holds.get(pds(2))?.resolve(undefined);
      await vi.waitFor(() => {
        expect(shared.set.origin(pds(2))).toBeDefined();
      });
      waiting(pds(0), "publishing");
      expect(toldOf(shared)).toEqual([]);

      for (let at = 0; at < 4; at += 1) {
        shared.clock.advance(20_000);
      }

      expect(toldOf(shared)).toEqual([
        {
          type: "preparing",
          pending: [
            { host: pds(0), awaiting: "publishing" },
            { host: pds(1), awaiting: "connecting" }
          ]
        }
      ]);
    });

    it("is told of again for a viewer who waits only once it's on another step", async () => {
      const { give, waiting } = held();
      await using shared = await sharing({
        hosts: [],
        give,
        ahead: () => [pds(0)]
      });
      const viewer = await admitted(shared);

      for (const what of [
        "publishing",
        "publishing",
        "answering",
        "publishing"
      ] as const) {
        waiting(pds(0), what);
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after another.
        await waitFor(shared, viewer, pds(0));
      }

      expect(
        toldOf(shared).filter(({ type }) => type === "delayed")
      ).toMatchObject([
        { host: pds(0), awaiting: "publishing" },
        { host: pds(0), awaiting: "answering" }
      ]);
    });
  });
});
