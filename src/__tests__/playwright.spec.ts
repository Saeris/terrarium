import dns from "node:dns";
import { existsSync } from "node:fs";
import {
  createServer,
  type IncomingHttpHeaders,
  type Server as HttpServer
} from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import {
  CompositeDidDocumentResolver,
  LocalActorResolver,
  PlcDidDocumentResolver,
  WellKnownHandleResolver
} from "@atcute/identity-resolver";
import { MemoryStore, OAuthClient } from "@atcute/oauth-node-client";
import { chromium, type Browser, type BrowserContext } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { launchOptions, route, signIn } from "../playwright";
import { startServer, type Server } from "../server";
import { createTerrarium, type Account, type Terrarium } from "../terrarium";
import { sandboxPorts } from "./ports";
import { PROCESS_HOOK_MS } from "./hooks";

/**
 * Most of what an ATProto app does happens in a browser: it resolves identities, reads PDSes, sends people to their PDS to sign in, and follows Jetstream, all at real addresses. Behind `route`, a Playwright page does all of that against the sandbox without being told, and can navigate to an account's PDS as an OAuth redirect would.
 */

const NOTE = "dev.terrarium.test.note";
const ROOM = "dev.terrarium.test.room";
const REFERENCE_BUILT = existsSync(
  fileURLToPath(new URL("../../dist/reference-child.mjs", import.meta.url))
);

/** A context whose sign-in page draws itself late, as a browser does under a full test suite's load: React schedules its first render through a MessageChannel, and each of its messages waits 300ms here. */
const drawingLate = async (
  browser: Browser,
  terrarium: Terrarium
): Promise<BrowserContext> => {
  const late = await browser.newContext();

  await route(late, terrarium);
  await late.addInitScript({
    content: `if (location.pathname === "/oauth/authorize") {
      const Real = MessageChannel;
      window.MessageChannel = class {
        constructor() {
          const real = new Real();
          this.port1 = real.port1;
          this.port2 = { postMessage: (message) => { setTimeout(() => { real.port2.postMessage(message); }, 300); } };
        }
      };
    }`
  });

  return late;
};

describe("terrarium inside a Playwright browser", () => {
  let terrarium: Terrarium;
  let alice: Account;
  let browser: Browser;
  let context: BrowserContext;

  /** An app's own OAuth client, as it would run on its server, put inside the sandbox at `host`: it reaches the sandbox through the fetch it's given, and its sign-in sends the page to `account`'s PDS. */
  const oauthApp = (
    host: string,
    scope: string,
    account: () => Account,
    sandbox: Terrarium = terrarium
  ): OAuthClient => {
    const origin = `https://${host}`;
    const sandboxFetch: typeof fetch = sandbox.fetch;
    const made = new OAuthClient({
      metadata: {
        client_id: `${origin}/client-metadata.json`,
        client_name: "Example",
        redirect_uris: [`${origin}/callback`],
        scope
      },
      actorResolver: new LocalActorResolver({
        handleResolver: new WellKnownHandleResolver({ fetch: sandboxFetch }),
        didDocumentResolver: new CompositeDidDocumentResolver({
          methods: {
            plc: new PlcDidDocumentResolver({ fetch: sandboxFetch })
          }
        })
      }),
      stores: { sessions: new MemoryStore(), states: new MemoryStore() },
      fetch: sandboxFetch
    });

    sandbox.mount(host, async (request) => {
      const url = new URL(request.url);

      switch (url.pathname) {
        case "/client-metadata.json": {
          return Response.json(made.metadata);
        }
        case "/sign-in": {
          const { url: authorize } = await made.authorize({
            target: {
              type: "account",
              identifier: account().handle as `${string}.${string}`
            }
          });

          return Response.redirect(authorize.href, 302);
        }
        case "/callback": {
          const { session } = await made.callback(url.searchParams);

          return new Response(`Signed in as ${session.did}`);
        }
        default: {
          return new Response("Not found", { status: 404 });
        }
      }
    });

    return made;
  };

  beforeAll(async () => {
    terrarium = await createTerrarium();
    alice = await terrarium.createAccount({ name: "alice" });
    await terrarium.seed("alice", [
      { collection: NOTE, rkey: "hello", record: { text: "hello, browser" } }
    ]);
    browser = await chromium.launch();
    context = await browser.newContext();
    await route(context, terrarium);
  }, PROCESS_HOOK_MS);

  afterAll(async () => {
    await browser.close();
    await terrarium.dispose();
  }, PROCESS_HOOK_MS);

  it("follows a redirect from an app to a PDS, as a sign-in does, keeping the app's cookie", async () => {
    terrarium.mount("app.example.internal", async (request) =>
      new URL(request.url).pathname === "/sign-in"
        ? new Response(null, {
            status: 302,
            headers: {
              location: `${alice.endpoint}/xrpc/com.atproto.repo.describeRepo?repo=${alice.did}`,
              "set-cookie": "state=abc; Path=/; Secure; HttpOnly"
            }
          })
        : new Response("app")
    );

    const page = await context.newPage();

    await page.goto("https://app.example.internal/sign-in");
    await page.waitForURL((url) => url.hostname === "alice.terrarium.test");

    await expect(page.locator("body").innerText()).resolves.toContain(
      alice.did
    );
    await expect(
      context.cookies("https://app.example.internal")
    ).resolves.toMatchObject([{ name: "state", value: "abc" }]);
  });

  it("keeps the page's fragment through a redirect, as a browser does, since an app may hand a credential over in one", async () => {
    terrarium.mount("site.example.internal", async (request) => {
      const { pathname } = new URL(request.url);

      // A static host's trailing slash, and a move that names a fragment of its own.
      return pathname === "/devices"
        ? new Response(null, {
            status: 307,
            headers: { location: "/devices/" }
          })
        : pathname === "/elsewhere"
          ? new Response(null, {
              status: 302,
              headers: { location: "/devices/#its-own" }
            })
          : new Response("<!doctype html><title>devices</title>", {
              headers: { "content-type": "text/html" }
            });
    });

    const page = await context.newPage();

    await page.goto("https://site.example.internal/devices#device_token=abc");
    await page.waitForURL((url) => url.pathname === "/devices/");

    expect(new URL(page.url()).hash).toBe("#device_token=abc");

    await page.goto("https://site.example.internal/elsewhere#mine");
    await page.waitForURL((url) => url.pathname === "/devices/");

    expect(new URL(page.url()).hash).toBe("#its-own");
  });

  it("follows a redirect inside fetch, as the browser would", async () => {
    terrarium.mount("api.example.internal", async (request) =>
      new URL(request.url).pathname === "/moved"
        ? new Response(null, {
            status: 303,
            headers: { location: "https://api.example.internal/here" }
          })
        : new Response("arrived", {
            headers: { "access-control-allow-origin": "*" }
          })
    );

    const page = await context.newPage();

    await page.goto(`${alice.endpoint}/`);

    await expect(
      page.evaluate(async () =>
        (await fetch("https://api.example.internal/moved")).text()
      )
    ).resolves.toBe("arrived");
  });

  // Chromium adds these only once a request is on the network, after Playwright has handed it to the sandbox. The reference PDS's sign-in page refuses a request without them, and an app's dev server may refuse a cross-site one that isn't a navigation.
  it("says what started each request, as a browser does on the network", async () => {
    const said: Record<string, Record<string, string | null>> = {};

    for (const host of ["meta.example.internal", "elsewhere.other.internal"]) {
      terrarium.mount(host, async (request) => {
        const { pathname } = new URL(request.url);

        said[`${host}${pathname}`] = Object.fromEntries(
          ["site", "mode", "dest"].map((name) => [
            name,
            request.headers.get(`sec-fetch-${name}`)
          ])
        );

        return new Response(
          pathname === "/"
            ? `<!doctype html><a href="https://elsewhere.other.internal/linked">away</a>`
            : "{}",
          {
            headers: {
              "content-type":
                pathname === "/" ? "text/html" : "application/json",
              "access-control-allow-origin": "*"
            }
          }
        );
      });
    }

    const page = await context.newPage();

    await page.goto("https://meta.example.internal/");
    await page.evaluate(async () => {
      await fetch("/own", { mode: "same-origin" });
      await fetch("https://elsewhere.other.internal/theirs");
    });
    await page.getByRole("link", { name: "away" }).click();
    await page.waitForURL("https://elsewhere.other.internal/linked");

    expect(said).toEqual({
      "meta.example.internal/": {
        site: "none",
        mode: "navigate",
        dest: "document"
      },
      "meta.example.internal/own": {
        site: "same-origin",
        mode: "same-origin",
        dest: "empty"
      },
      "elsewhere.other.internal/theirs": {
        site: "cross-site",
        mode: "cors",
        dest: "empty"
      },
      "elsewhere.other.internal/linked": {
        site: "cross-site",
        mode: "navigate",
        dest: "document"
      }
    });
  });

  it("navigates to an account's PDS, as an OAuth redirect does", async () => {
    const page = await context.newPage();
    const response = await page.goto(
      `${alice.endpoint}/xrpc/com.atproto.repo.describeRepo?repo=${alice.did}`
    );

    expect(response?.status()).toBe(200);
    await expect(response?.json()).resolves.toMatchObject({
      did: alice.did,
      handle: "alice.test"
    });
  });

  it("resolves and reads from inside the page, at plc.directory and the PDS its DID names", async () => {
    const page = await context.newPage();

    await page.goto(`${alice.endpoint}/`);

    const text = await page.evaluate(async (did) => {
      const document = (await (
        await fetch(`https://plc.directory/${did}`)
      ).json()) as { service: { serviceEndpoint: string }[] };
      const pds = document.service[0]?.serviceEndpoint ?? "";
      const record = (await (
        await fetch(
          `${pds}/xrpc/com.atproto.repo.getRecord?repo=${did}&collection=dev.terrarium.test.note&rkey=hello`
        )
      ).json()) as { value: { text: string } };

      return record.value.text;
    }, alice.did);

    expect(text).toBe("hello, browser");
  });

  it("follows Jetstream at Bluesky's address from inside the page", async () => {
    const page = await context.newPage();

    await page.goto(`${alice.endpoint}/`);

    const arrived = page.evaluate(
      async (did) =>
        new Promise<string>((resolve) => {
          const socket = new WebSocket(
            `wss://jetstream2.us-east.bsky.network/subscribe?wantedDids=${did}`
          );

          socket.addEventListener("message", (event: { data: unknown }) => {
            const message = JSON.parse(String(event.data)) as {
              commit?: { record?: { text?: string } };
            };

            if (message.commit?.record?.text === "seen by the page") {
              resolve("seen by the page");
            }
          });
        }),
      alice.did
    );

    // Long enough for the page to have connected before the write.
    await page.waitForTimeout(500);
    await terrarium.seed("alice", [
      { collection: NOTE, record: { text: "seen by the page" } }
    ]);

    await expect(arrived).resolves.toBe("seen by the page");
  });

  it("follows Jetstream's v2 stream from inside the page, subprotocol and all", async () => {
    const page = await context.newPage();
    const since = Date.now() * 1000;

    await page.goto(`${alice.endpoint}/`);
    await terrarium.seed("alice", [
      { collection: NOTE, record: { text: "v2 in the page" } }
    ]);
    // Long enough for the write to reach Jetstream, to be replayed from the time.
    await page.waitForTimeout(300);

    const first = await page.evaluate(
      async ({ did, cursor }) =>
        new Promise<unknown>((resolve) => {
          const socket = new WebSocket(
            `wss://jetstream2.us-east.bsky.network/xrpc/network.bsky.jetstream.subscribeEvents?dids=${did}&cursor=${cursor}`,
            "xrpc.v1.json"
          );

          socket.addEventListener("message", (event: { data: unknown }) => {
            resolve(JSON.parse(String(event.data)));
          });
          socket.addEventListener("close", ({ code, reason }) => {
            resolve({ code, reason });
          });
        }),
      { did: alice.did, cursor: String(since) }
    );

    expect(first).toMatchObject({
      payload: {
        $type: "network.bsky.jetstream.subscribeEvents#commit",
        record: { text: "v2 in the page" }
      }
    });
  });

  it("keeps the page off the internet when asked, but not off this machine, where the app under test runs", async () => {
    const local = createServer((_, response) => {
      response.end("local");
    });

    await new Promise<void>((resolve) => {
      local.listen(0, "127.0.0.1", resolve);
    });

    const { port } = local.address() as AddressInfo;
    const strict = await browser.newContext();

    await route(strict, terrarium, { unowned: "refuse" });

    const page = await strict.newPage();

    expect((await page.goto("https://example.com/"))?.status()).toBe(502);
    expect((await page.goto(`http://127.0.0.1:${port}/`))?.status()).toBe(200);
    await expect(
      page.evaluate(
        async () =>
          new Promise<number>((resolve) => {
            new WebSocket("wss://example.com/").addEventListener(
              "close",
              (event) => {
                resolve(event.code);
              }
            );
          })
      )
    ).resolves.toBe(1008);

    await strict.close();
    local.close();
  });

  // Playwright can't route a request that follows a redirect inside `fetch`, so `route` follows it from this process, where nothing but `route` itself keeps it off the network, or keeps what the page sent one server from the next.
  describe("a redirect inside fetch that leaves the sandbox", () => {
    const OUTSIDE = "outside.example.org";
    /** What reached the server standing in for the internet: a listener on this machine, at a public name only this process's own lookups know. */
    const arrived: IncomingHttpHeaders[] = [];
    let internet: HttpServer;
    let outside: string;

    beforeAll(async () => {
      internet = createServer((request, response) => {
        arrived.push(request.headers);
        response.end("outside");
      });
      await new Promise<void>((resolve) => {
        internet.listen(0, "127.0.0.1", resolve);
      });
      outside = `http://${OUTSIDE}:${String((internet.address() as AddressInfo).port)}`;

      const { lookup } = dns;

      vi.spyOn(dns, "lookup").mockImplementation(
        (name: string, ...rest: unknown[]) => {
          Reflect.apply(lookup, dns, [
            name === OUTSIDE ? "127.0.0.1" : name,
            ...rest
          ]);
        }
      );

      const credentials = async (request: Request): Promise<Response> =>
        Response.json({
          authorization: request.headers.get("authorization"),
          cookie: request.headers.get("cookie"),
          proxy: request.headers.get("proxy-authorization")
        });

      terrarium.mount("leaving.example.internal", async (request) => {
        const { pathname, searchParams } = new URL(request.url);

        return pathname === "/to"
          ? new Response(null, {
              status: 302,
              headers: { location: searchParams.get("url") ?? "" }
            })
          : credentials(request);
      });
      terrarium.mount("beside.example.internal", credentials);
    });

    afterAll(async () => {
      vi.restoreAllMocks();
      await new Promise((resolve) => {
        internet.close(resolve);
      });
    });

    /** What a page signed in to an app gets when it asks the app for something the app says is at `to`. */
    const ask = async (
      from: BrowserContext,
      to: string
    ): Promise<{ status: number; text: string }> => {
      await from.addCookies([
        {
          name: "session",
          value: "secret",
          url: "https://leaving.example.internal"
        }
      ]);

      const page = await from.newPage();

      await page.goto("https://leaving.example.internal/");

      const answer = await page.evaluate(
        async (path) => {
          const response = await fetch(path, {
            headers: { authorization: "Bearer secret" }
          });

          return { status: response.status, text: await response.text() };
        },
        `/to?url=${encodeURIComponent(to)}`
      );

      await page.close();

      return answer;
    };

    it("is refused as a request straight there is, when the page is kept off the internet", async () => {
      const said = vi.spyOn(console, "error").mockImplementation(() => {
        // Heard here, not printed.
      });
      const strict = await browser.newContext();
      const mark = terrarium.events.mark("a redirect out");

      arrived.length = 0;

      try {
        await route(strict, terrarium, { unowned: "refuse" });

        const refusal = `Terrarium refused a request to ${outside}, which it doesn't own.`;

        await expect(ask(strict, `${outside}/out`)).resolves.toEqual({
          status: 502,
          text: refusal
        });
        expect(arrived).toEqual([]);
        expect(said).toHaveBeenCalledWith(refusal);
        await expect(
          terrarium.events.list({ since: mark.seq, component: "playwright" })
        ).resolves.toContainEqual(
          expect.objectContaining({
            to: "refused",
            failed: true,
            data: expect.objectContaining({
              url: `${outside}/out`,
              status: 502
            })
          })
        );
      } finally {
        said.mockRestore();
        await strict.close();
      }
    });

    it("reaches this machine, where the app's other services are, even then", async () => {
      const strict = await browser.newContext();

      try {
        await route(strict, terrarium, { unowned: "refuse" });
        await expect(
          ask(strict, outside.replace(OUTSIDE, "127.0.0.1"))
        ).resolves.toEqual({ status: 200, text: "outside" });
      } finally {
        await strict.close();
      }
    });

    it("goes to the network by default, without the credentials the page sent the app", async () => {
      arrived.length = 0;

      await expect(ask(context, `${outside}/out`)).resolves.toEqual({
        status: 200,
        text: "outside"
      });
      expect(arrived).toHaveLength(1);
      expect(arrived[0]).not.toHaveProperty("authorization");
      expect(arrived[0]).not.toHaveProperty("cookie");
    });

    it("keeps credentials on the app's own origin, and drops them on the way to another of the sandbox's", async () => {
      const landing = async (origin: string): Promise<unknown> =>
        JSON.parse((await ask(context, `${origin}/credentials`)).text);

      await expect(
        landing("https://leaving.example.internal")
      ).resolves.toEqual({
        authorization: "Bearer secret",
        cookie: "session=secret",
        proxy: null
      });
      await expect(landing("https://beside.example.internal")).resolves.toEqual(
        { authorization: null, cookie: null, proxy: null }
      );
    });
  });

  // A page that reaches the real network, or is kept from it, says nothing of it: the sandbox's event log has to.
  it("records what a page let out to the network, and what it was kept from", async () => {
    terrarium.mount(
      "leaky.example.internal",
      async () =>
        new Response("<!doctype html><title>Leaky</title>", {
          headers: { "content-type": "text/html" }
        })
    );

    const mark = terrarium.events.mark("a page leaks");
    const page = await context.newPage();
    const strict = await browser.newContext();

    await route(strict, terrarium, { unowned: "refuse" });
    await page.goto("https://leaky.example.internal/");
    await page.evaluate(async () => {
      try {
        await fetch("https://leak.invalid/out");
      } catch {
        // It doesn't resolve: what matters is that it was let out.
      }
    });
    await (await strict.newPage()).goto("https://example.com/");

    const outside = async (): Promise<unknown[]> =>
      (
        await terrarium.events.list({
          since: mark.seq,
          component: "playwright"
        })
      )
        .filter(({ to }) => to === "network" || to === "refused")
        .map((event) => event.kind === "request" && [event.to, event.data.url]);

    await expect.poll(outside).toEqual(
      expect.arrayContaining([
        ["network", "https://leak.invalid/out"],
        ["refused", "https://example.com/"]
      ])
    );
    await strict.close();
    await page.close();
  });

  // A context can outlive what it was routed to, as a browser kept across a suite's sandboxes does: once the routes are taken away, its pages go where they were going, and nothing they do lands in that sandbox's log.
  it("takes its routes and listeners away again once what it gave back is disposed", async () => {
    const own = await browser.newContext();
    const pds = `${alice.endpoint}/xrpc/com.atproto.server.describeServer`;

    try {
      const page = await own.newPage();

      {
        // oxlint-disable-next-line eslint/no-unused-vars -- held for its scope, which is what `await using` is for.
        await using _routed = await route(own, terrarium);

        expect((await page.goto(pds))?.ok()).toBe(true);
      }

      const mark = terrarium.events.mark("unrouted");

      // The network has no terrarium.test.
      await expect(page.goto(pds)).rejects.toThrow();
      // Heard by every listener on the context, the sandbox's too if it were still there, before this one.
      await Promise.all([
        own.waitForEvent("requestfailed"),
        page.goto("https://leak.invalid/").catch(() => undefined)
      ]);
      await expect(
        terrarium.events.list({ since: mark.seq, component: "playwright" })
      ).resolves.toEqual([]);
    } finally {
      await own.close();
    }
  });

  describe("signing in with OAuth", () => {
    const app = "https://oauth.example.internal";
    let client: OAuthClient;

    beforeAll(() => {
      // Her own notes, and rooms of notes (atproto spaces) she may make.
      client = oauthApp(
        "oauth.example.internal",
        `atproto repo:${NOTE} space:${ROOM}?collection=${NOTE}&manage=create`,
        () => alice
      );
    });

    it("signs an account in on its PDS's own page, and the app's session writes as her", async () => {
      const page = await context.newPage();

      await page.goto(`${app}/sign-in`);
      await signIn(page, alice);

      await expect(page.locator("body").innerText()).resolves.toBe(
        `Signed in as ${alice.did}`
      );

      // The tokens are real: DPoP-bound, scoped, and accepted by her PDS for a write.
      const session = await client.restore(alice.did);
      const created = await session.handle(
        "/xrpc/com.atproto.repo.createRecord",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            repo: alice.did,
            collection: NOTE,
            record: { $type: NOTE, text: "signed in" }
          })
        }
      );

      expect(created.status).toBe(200);
    });

    it("grants the spaces the app asked for, and only those, as the network's PDSes do", async () => {
      const page = await context.newPage();

      await page.goto(`${app}/sign-in`);
      await signIn(page, alice);

      const session = await client.restore(alice.did);
      const createSpace = async (spaceType: string): Promise<Response> =>
        session.handle("/xrpc/com.atproto.space.createSpace", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            spaceType,
            policy: { $type: "com.atproto.memberspace.policy" }
          })
        });

      const room = await createSpace(ROOM);

      // With what it said, so a refusal reads as one.
      expect({
        status: room.status,
        said: await room.clone().text()
      }).toMatchObject({ status: 200 });

      const { space } = (await room.json()) as { space: string };
      const note = await session.handle(
        "/xrpc/com.atproto.space.createRecord",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            space,
            repo: alice.did,
            collection: NOTE,
            record: { $type: NOTE, text: "in a room" }
          })
        }
      );

      expect(note.status).toBe(200);

      // A space of a type her grant doesn't name is refused, so an app learns here which scopes it needs.
      const other = await createSpace("dev.terrarium.test.other");

      expect(other.status).toBe(403);
      await expect(other.json()).resolves.toMatchObject({
        error: "InsufficientScope"
      });
    });

    // A forum or group app asks for every space of its type she's in, whoever owns it (`authority=*`). Since the spaces beta, Cirrus's consent page won't grant that until she ticks that she understands, so a sign-in that only clicked Allow would stall there: signIn approves what the app asks, as it did before.
    it("ticks what the PDS makes her acknowledge before it grants every space of a type she's in", async () => {
      oauthApp(
        "forum.example.internal",
        `atproto space:${ROOM}?authority=*&collection=${NOTE}`,
        () => alice
      );

      const page = await context.newPage();

      await page.goto("https://forum.example.internal/sign-in");
      // The page asks, or this test proves nothing about it.
      await page
        .getByRole("checkbox", { name: /^I understand/u })
        .waitFor({ timeout: 10_000 });
      await signIn(page, alice);

      await expect(page.locator("body").innerText()).resolves.toBe(
        `Signed in as ${alice.did}`
      );
    }, 60_000);

    it("says why the PDS refused, rather than waiting on a page that never moves", async () => {
      const page = await context.newPage();

      await page.goto(`${app}/sign-in`);

      await expect(
        signIn(page, { ...alice, password: "not her password" })
      ).rejects.toThrow(
        "alice.test's PDS refused the sign-in: Invalid password"
      );
    });

    // A test can't `route` to a sandbox in another process, such as the one an app's dev server runs under the Vite plugin: it has only the control API's address, and drives a browser on the sandbox's proxy.
    describe("in a sandbox the test reaches only by its control API", () => {
      let server: Server;
      let remote: Browser;

      beforeAll(async () => {
        server = await startServer(await sandboxPorts());
        const carol = await server.terrarium.createAccount({ name: "carol" });

        oauthApp(
          "remote.example.internal",
          `atproto repo:${NOTE}`,
          () => carol,
          server.terrarium
        );
        remote = await chromium.launch(await launchOptions(server.url));
      }, PROCESS_HOOK_MS);

      afterAll(async () => {
        await remote.close();
        await server.close();
      }, PROCESS_HOOK_MS);

      it("signs an account in through a browser launched on its proxy, as the control API gives the account", async () => {
        const carol = (await (
          await fetch(`${server.url}/accounts/carol`)
        ).json()) as Account;
        const page = await remote.newPage();

        await page.goto("https://remote.example.internal/sign-in");
        await signIn(page, carol);

        await expect(page.locator("body").innerText()).resolves.toBe(
          `Signed in as ${carol.did}`
        );
      }, 60_000);
    });

    // The reference PDS is what bsky.social runs: an app's sign-in has to get through its page, behind `route`, as it gets through Cirrus's.
    describe("on the reference PDS", () => {
      const referenceApp = "https://reference.example.internal";
      let bob: Account;
      let referenceClient: OAuthClient;

      beforeAll(async () => {
        if (!REFERENCE_BUILT) {
          throw new Error(
            "dist/reference-child.mjs is missing: build with `vp pack` before testing the reference PDS."
          );
        }

        bob = await terrarium.createAccount({
          name: "bob",
          engine: "reference"
        });
        referenceClient = oauthApp(
          "reference.example.internal",
          `atproto repo:${NOTE}`,
          () => bob
        );
      }, 120_000);

      it("signs an account in on its page, which asks for the password and then for consent, and the app's session writes as him", async () => {
        const page = await context.newPage();

        await page.goto(`${referenceApp}/sign-in`);
        await signIn(page, bob);

        await expect(page.locator("body").innerText()).resolves.toBe(
          `Signed in as ${bob.did}`
        );

        const session = await referenceClient.restore(bob.did);
        const created = await session.handle(
          "/xrpc/com.atproto.repo.createRecord",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              repo: bob.did,
              collection: NOTE,
              record: { $type: NOTE, text: "signed in" }
            })
          }
        );

        expect(created.status).toBe(200);
      }, 60_000);

      // Since the spaces beta, its consent page won't grant every space of every type he's in (`space:*?authority=*`) until he ticks that he understands: signIn approves what the app asks, as it did before.
      it("ticks what it makes him acknowledge before it grants every space he's in", async () => {
        oauthApp(
          "everything.example.internal",
          "atproto space:*?authority=*",
          () => bob
        );

        const page = await context.newPage();

        await page.goto("https://everything.example.internal/sign-in");
        await signIn(page, bob);

        await expect(page.locator("body").innerText()).resolves.toBe(
          `Signed in as ${bob.did}`
        );
      }, 60_000);

      it("says why it refused", async () => {
        // A context of its own, with no session from the sign-in before to pick an account from.
        const fresh = await browser.newContext();

        await route(fresh, terrarium);

        const page = await fresh.newPage();

        await page.goto(`${referenceApp}/sign-in`);

        await expect(
          signIn(page, { ...bob, password: "not his password" })
        ).rejects.toThrow(
          "bob.reference.test's PDS refused the sign-in: Wrong identifier or password"
        );
        await fresh.close();
      }, 60_000);

      // Its page has neither its form nor its refusal at its load event: it draws them afterwards, and a test on a busy machine reached it before it had.
      it("waits for its page to draw itself before reading it", async () => {
        const late = await drawingLate(browser, terrarium);

        try {
          const page = await late.newPage();

          await page.goto(`${referenceApp}/sign-in`);
          await signIn(page, bob);

          await expect(page.locator("body").innerText()).resolves.toBe(
            `Signed in as ${bob.did}`
          );
        } finally {
          await late.close();
        }
      }, 60_000);

      // A request it won't take is drawn as a page with no form, and is said to be refused with what that page says, not waited out.
      it("says what it said when it refused the authorization itself, once it has drawn the refusal", async () => {
        const late = await drawingLate(browser, terrarium);

        try {
          const page = await late.newPage();

          await page.goto(
            `${bob.endpoint}/oauth/authorize?${new URLSearchParams({
              client_id: `${referenceApp}/client-metadata.json`,
              request_uri: "urn:ietf:params:oauth:request_uri:req-none"
            }).toString()}`
          );

          await expect(signIn(page, bob)).rejects.toThrow(
            /^bob\.reference\.test's PDS refused the authorization: \S/u
          );
        } finally {
          await late.close();
        }
      }, 60_000);
    });
  });
});
