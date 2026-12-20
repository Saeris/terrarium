import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type RequestListener
} from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  door,
  doorstep,
  faceSets,
  REFUSAL,
  type DoorOptions,
  type Faces,
  type FaceSets
} from "../outside";
import {
  share,
  type Clock,
  type Share,
  type ShareEvent,
  type ShareOptions
} from "../share";
import { standIn, tunnels, type Tunnels } from "./tunnel";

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

/** `faces`, as a share is given them: they have nothing of their own to let go of. */
const held = (faces: Faces): Faces & AsyncDisposable => ({
  app: faces.app,
  origin: (host) => faces.origin(host),
  open: async (host) => faces.open(host),
  host: (authority) => faces.host(authority),
  async [Symbol.asyncDispose]() {
    // Nothing to let go of.
  }
});

interface Shared extends AsyncDisposable {
  readonly share: Share;
  /** The share's faces, and its app's address among them. */
  readonly set: Tunnels;
  readonly app: string;
  readonly sets: FaceSets;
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

/** A dev server behind the door, as the app at web.internal, which answers with `app`, with a sandbox that answers with `sandbox`, a stand-in for tunnels in front of it, and a share open at the tunnels' addresses, `hosts` among them already. */
const sharing = async ({
  hosts = ["alice.terrarium.test"],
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
      asked.push(request.headers);
      sandbox(request, response);
    })
  );
  let listening = 0;
  const sets = faceSets();
  const options_: DoorOptions = {
    control: `http://127.0.0.1:${String(control.port)}`,
    app: APP,
    port: () => listening,
    faces: sets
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
        doorstep(server, options_);
      }
    )
  );

  listening = dev.port;
  stack.defer(() => {
    for (const socket of sockets) {
      socket.destroy();
    }
  });

  const tunnel = stack.use(await standIn(dev.port));
  const set = tunnels(tunnel.port, hosts);
  const shared = share({
    sets,
    faces: async () => held(set),
    clock,
    on: (event) => {
      events.push(event);
    },
    ...options
  });

  stack.use(shared);
  await shared.open();

  const moved = stack.move();

  return {
    share: shared,
    set,
    app: new URL(set.app).host,
    sets,
    tunnel: tunnel.port,
    port: dev.port,
    seen,
    asked,
    upgraded,
    events,
    clock,
    at: (host) => new URL(set.origin(host) ?? "http://nowhere").host,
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
): Promise<{ id: number; cookie: string }> => {
  const cookie = cookieIn(await redeem(shared, shared.share.invite().url));
  const { id } = shared.share.viewers().at(-1) ?? { id: 0 };

  if (shared.share.viewers().at(-1)?.state === "knocking") {
    shared.share.admit(id);
  }

  return { id, cookie };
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
  cache: "no-store",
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

    // A plugin may listen for requests that expect `100 Continue`, which Node then hands to it instead of as a `request`: a way past the gate if only requests and WebSockets were gated.
    it("turns away anything else that arrives at its addresses, even from a viewer it let in", async () => {
      await using shared = await sharing();
      const { cookie } = await admitted(shared);
      const answer = await ask(shared.port, shared.app, {
        method: "POST",
        headers: { cookie, expect: "100-continue" },
        body: "x"
      });

      expect(told(answer)).toEqual(REFUSED);
      expect(shared.seen).toEqual([]);
    });

    it("is the only way to answer at a set's addresses", () => {
      const sets = faceSets();
      const faces = tunnels(1, ["alice.terrarium.test"]);

      expect(() =>
        // @ts-expect-error -- what's tested: there's no adding a set without a gate.
        sets.add(faces)
      ).toThrow(TypeError);
      expect(sets.find(new URL(faces.app).host)).toBeUndefined();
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
          "cache-control": "no-store",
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
          "cache-control": "no-store",
          "referrer-policy": "no-referrer"
        }
      });
      expect(redeemed.headers["set-cookie"]).toEqual([
        expect.stringMatching(
          /^__Host-terrarium=[\w-]{43}; Path=\/; Max-Age=28800; Secure; HttpOnly; SameSite=Lax$/u
        )
      ]);
      expect(shared.events.at(-1)).toEqual({
        type: "knocking",
        viewer: {
          id: 1,
          state: "knocking",
          identity: { kind: "named", name: "Ada Lovelace" },
          userAgent: "Example/1.0",
          from: "127.0.0.1",
          since: shared.clock.now(),
          expires: shared.clock.now() + 8 * HOUR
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
          "cache-control": "no-store",
          "referrer-policy": "no-referrer"
        }
      });
      expect(waiting.body).toContain(`<meta http-equiv="refresh" content="2">`);
      expect(told(await ask(tunnel, app, { headers: { cookie } }))).toEqual(
        REFUSED
      );

      hosting.admit(1);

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
      expect(shared.seen.at(-1)?.rawHeaders.join("\n")).not.toContain(
        "__Host-terrarium"
      );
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

    it("turn away a viewer the host denies", async () => {
      await using shared = await sharing();
      const cookie = cookieIn(await redeem(shared, shared.share.invite().url));

      shared.share.deny(1);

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
    it("ends when the host revokes it, at their next request, and closes their WebSockets", async () => {
      await using shared = await sharing();
      const { id, cookie } = await admitted(shared);
      const socket = await socketAt(shared.tunnel, shared.app, { cookie });

      expect(socket).toBeDefined();
      expect(shared.upgraded).toMatchObject([
        { headers: { "sec-websocket-protocol": "vite-hmr" } }
      ]);
      expect(shared.upgraded[0]?.headers.cookie).toBeUndefined();

      const closed = closing(socket);

      shared.share.revoke(id);
      await closed;

      expect(
        told(await ask(shared.tunnel, shared.app, { headers: { cookie } }))
      ).toEqual(REFUSED);
      expect(shared.events.at(-1)).toMatchObject({
        type: "revoked",
        viewer: { id }
      });
    });

    it("ends for everyone when the share closes, closing their WebSockets, and the share's addresses are no set's", async () => {
      await using shared = await sharing();
      const sockets = await Promise.all(
        [await admitted(shared), await admitted(shared)].map(
          async ({ cookie }) => socketAt(shared.tunnel, shared.app, { cookie })
        )
      );
      const closed = Promise.all(sockets.map(closing));

      await shared.share.close();
      await closed;

      expect(sockets.every((socket) => socket !== undefined)).toBe(true);
      expect(shared.share.state).toBe("closed");
      expect(shared.share.viewers()).toMatchObject([
        { state: "revoked" },
        { state: "revoked" }
      ]);
      expect(shared.sets.find(shared.app)).toBeUndefined();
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
      expect(shared.share.viewers()).toMatchObject([{ state: "expired" }]);
    });

    it("is good only at the address its cookie was given at, and in no other share", async () => {
      await using shared = await sharing();
      const { cookie } = await admitted(shared);
      const two = share({
        sets: shared.sets,
        faces: async () =>
          held(tunnels(shared.tunnel, [], { domain: "two.example" })),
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
          "cache-control": "no-store",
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

      shared.share.revoke(id);

      const letGo = await present(alice, lastly);

      expect([replayed, atApp, afterwards, tooLate, letGo].map(told)).toEqual(
        Array.from({ length: 5 }, () => REFUSED)
      );
      expect(shared.asked).toEqual([]);
    });
  });

  describe("states", () => {
    it("move a viewer only as their state allows", async () => {
      await using shared = await sharing();
      const { share: hosting } = shared;

      await redeem(shared, hosting.invite().url);
      await redeem(shared, hosting.invite().url);
      hosting.admit(1);
      hosting.deny(2);

      expect(() => {
        hosting.admit(1);
      }).toThrow("viewer 1 is admitted, so can't be admitted");
      expect(() => {
        hosting.deny(1);
      }).toThrow("viewer 1 is admitted, so can't be denied");
      expect(() => {
        hosting.admit(2);
      }).toThrow("viewer 2 is denied, so can't be admitted");
      expect(() => {
        hosting.revoke(2);
      }).toThrow("viewer 2 is denied, so can't be revoked");
      expect(() => {
        hosting.admit(3);
      }).toThrow("no viewer 3");

      hosting.revoke(1);

      expect(() => {
        hosting.admit(1);
      }).toThrow("viewer 1 is revoked, so can't be admitted");
      expect(hosting.viewers()).toMatchObject([
        { id: 1, state: "revoked" },
        { id: 2, state: "denied" }
      ]);
    });

    it("open a share once, have it invite only while it's open, and close it once", async () => {
      const sets = faceSets();
      const asked = vi.fn<() => Promise<Faces & AsyncDisposable>>(async () =>
        held(tunnels(1))
      );
      const never = share({ sets, faces: asked });

      expect(() => never.invite()).toThrow(
        "a share that's idle invites nobody"
      );
      await never.close();
      expect(never.state).toBe("closed");
      await expect(never.open()).rejects.toThrow(
        "a share that's closed can't open"
      );
      expect(asked).not.toHaveBeenCalled();

      const once = share({ sets, faces: asked });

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

    it("let go of a share's addresses when it closes while they're opening, or they fail to open", async () => {
      const sets = faceSets();
      const faces = tunnels(1);
      const disposed = vi.fn<() => Promise<void>>(async () => undefined);
      let given: ((faces: Faces & AsyncDisposable) => void) | undefined;
      const slow = share({
        sets,
        faces: async () =>
          new Promise((resolve) => {
            given = resolve;
          })
      });
      const opening = slow.open();

      expect(slow.state).toBe("opening");

      const closed = slow.close();

      given?.({ ...held(faces), [Symbol.asyncDispose]: disposed });
      await opening;
      await closed;

      expect(slow.state).toBe("closed");
      expect(disposed).toHaveBeenCalledOnce();
      expect(sets.find(new URL(faces.app).host)).toBeUndefined();

      const failing = share({
        sets,
        faces: async () => {
          throw new Error("no tunnel");
        }
      });

      await expect(failing.open()).rejects.toThrow("no tunnel");
      expect(failing.state).toBe("closed");
    });
  });
});
