import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Interface } from "node:readline";
import { setImmediate as tick } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import {
  CompositeDidDocumentResolver,
  LocalActorResolver,
  PlcDidDocumentResolver,
  WellKnownHandleResolver
} from "@atcute/identity-resolver";
import { MemoryStore, OAuthClient } from "@atcute/oauth-node-client";
import { chromium } from "playwright-core";
import {
  createLogger,
  createServer,
  type Logger,
  type Plugin,
  type ServerOptions,
  type ViteDevServer
} from "vite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import {
  loadConfig,
  provision,
  type Sharing,
  type TerrariumConfig
} from "../config";
import { doorstep, faceSets, type FaceSets } from "../outside";
import { signIn } from "../playwright";
import { share, type Viewer } from "../share";
import { isRunning, startServer, type Server } from "../server";
import type { Account, EngineName } from "../terrarium";
import { terrarium } from "../vite";
import { freePorts, sandboxPorts } from "./ports";
import { PROCESS_HOOK_MS } from "./hooks";
import { anyone, standIn, tunnels } from "./tunnel";

/**
 * The Vite plugin is where an app says what sandbox it needs. `vite dev` must bring it up with the accounts and records named, reachable from the dev server's own process at the network's addresses, as the app's server code will look for them. The records are written every time, so the config stays what's there. A restart (an edited config) must not take the sandbox down under the new server, a sandbox someone else started must outlive the dev server, and Vitest's own server is left alone, since tests make their own sandboxes. The CLI reads the same options from the config file.
 */

const NOTE = "dev.terrarium.test.note";

interface Listed {
  records: { value: { text: string } }[];
}

/** What an app's server code finds: the DID's document at plc.directory, then the notes on the PDS it names. */
const notesOf = async (did: string): Promise<string[]> => {
  const document = (await (
    await fetch(`https://plc.directory/${did}`)
  ).json()) as { service: { serviceEndpoint: string }[] };
  const pds = document.service[0]?.serviceEndpoint ?? "";
  const listed = (await (
    await fetch(
      `${pds}/xrpc/com.atproto.repo.listRecords?repo=${did}&collection=${NOTE}`
    )
  ).json()) as Listed;

  return listed.records.map(({ value }) => value.text);
};

const accountAt = async (url: string, name: string): Promise<Account> =>
  (await (await fetch(`${url}/accounts/${name}`)).json()) as Account;

/** What a browser gets from the dev server on `port` when it asks for `path` at `host`: any name under `.localhost` is this machine to a browser, which Node's own lookup doesn't promise, so the request goes to the loopback address under that name. */
const browse = async (
  port: number,
  host: string,
  path: string
): Promise<{ status: number; location: string | undefined; body: string }> =>
  new Promise((resolve, reject) => {
    httpRequest(
      { host: "127.0.0.1", port, path, headers: { host } },
      (response) => {
        let body = "";

        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
        });
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            location: response.headers.location,
            body
          });
        });
      }
    )
      .on("error", reject)
      .end();
  });

const REFERENCE_BUILT = existsSync(
  fileURLToPath(new URL("../../dist/reference-child.mjs", import.meta.url))
);

/** The page of the app below, which signs in from its own script. */
const SCRIPTED_PAGE = `<!doctype html><html><head><title>Example</title></head><body><button onclick="fetch('/sign-in', { method: 'POST' }).then((answer) => answer.json()).then(({ url }) => { window.location.href = url; })">Sign in</button></body></html>`;

/** Whichever `fetch` the process has when it's called: the plugin points it at the sandbox only once the dev server is made. */
const networkFetch: typeof fetch = async (input, init) => fetch(input, init);

/** An app at `host` whose page starts its sign-in from a script, as `@svelte-atproto/oauth`'s `oauthLogin` does: it posts to the app's server, which answers with the account's authorize URL rather than a redirect, and the page goes there itself. Its OAuth client runs in the dev server's own process, and reaches the sandbox at the network's addresses, as the app's server code does under the plugin. */
const scriptedSignIn = (host: string, account: () => Account): Plugin => {
  const origin = `https://${host}`;
  const client = new OAuthClient({
    metadata: {
      client_id: `${origin}/client-metadata.json`,
      client_name: "Example",
      redirect_uris: [`${origin}/callback`],
      scope: "atproto"
    },
    actorResolver: new LocalActorResolver({
      handleResolver: new WellKnownHandleResolver({ fetch: networkFetch }),
      didDocumentResolver: new CompositeDidDocumentResolver({
        methods: { plc: new PlcDidDocumentResolver({ fetch: networkFetch }) }
      })
    }),
    stores: { sessions: new MemoryStore(), states: new MemoryStore() },
    fetch: networkFetch
  });

  return {
    name: "a-scripted-sign-in",
    configureServer({ middlewares }) {
      middlewares.use((request, response, next) => {
        const url = new URL(request.url ?? "/", origin);

        const route = async (): Promise<void> => {
          switch (`${request.method ?? "GET"} ${url.pathname}`) {
            case "GET /": {
              response
                .writeHead(200, { "content-type": "text/html" })
                .end(SCRIPTED_PAGE);

              return;
            }
            case "GET /client-metadata.json": {
              response
                .writeHead(200, { "content-type": "application/json" })
                .end(JSON.stringify(client.metadata));

              return;
            }
            case "POST /sign-in": {
              const { url: authorize } = await client.authorize({
                target: {
                  type: "account",
                  identifier: account().handle as `${string}.${string}`
                }
              });

              response
                .writeHead(200, { "content-type": "application/json" })
                .end(JSON.stringify({ url: authorize.href }));

              return;
            }
            case "GET /callback": {
              const { session } = await client.callback(url.searchParams);

              response
                .writeHead(200, { "content-type": "text/plain" })
                .end(`Signed in as ${session.did}`);

              return;
            }
            default: {
              next();
            }
          }
        };

        // What went wrong in the app, said where the test will see it.
        void (async (): Promise<void> => {
          try {
            await route();
          } catch (error) {
            response
              .writeHead(500, { "content-type": "text/plain" })
              .end(error instanceof Error ? error.message : String(error));
          }
        })();
      });
    }
  };
};

/** The door's step in front of the dev server, answering at `sets` of faces beside the door's own, for the app at `web.internal`: the plugin's own step has none until tunnels give it some. */
const atFaces = (control: string, sets: FaceSets): Plugin => ({
  name: "at-other-faces",
  configureServer({ httpServer }) {
    if (httpServer === null) {
      return;
    }

    doorstep(httpServer, {
      control,
      app: "web.internal",
      port: () => {
        const address = httpServer.address();

        return typeof address === "object" && address !== null
          ? address.port
          : undefined;
      },
      faces: sets
    });
  }
});

/** A stand-in for cloudflared, which isn't run in tests: it prints what a quick tunnel prints. */
const FAKE_CLOUDFLARED = fileURLToPath(
  new URL("./fixtures/cloudflared.js", import.meta.url)
);

/** Whether the process `pid` is still running. */
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
};

/** Where the stand-in's tunnels are: every name under it is this machine to the browser the tests launch, as a tunnel's address leads here. */
const TUNNELS = "tunnel.example";

const TUNNELLED_CHROMIUM = {
  args: [`--host-resolver-rules=MAP *.${TUNNELS} 127.0.0.1`]
};

/** A dev server, as `vite dev` makes one: outside Vitest, which this file runs in. Without a port of its own unless it's given `server` options. */
const develop = async (
  root: string,
  options: TerrariumConfig,
  server?: ServerOptions,
  plugins: Plugin[] = [],
  customLogger?: Logger
): Promise<ViteDevServer> => {
  vi.stubEnv("VITEST", undefined);

  try {
    return await createServer({
      configFile: false,
      root,
      logLevel: "silent",
      ...(customLogger !== undefined && { customLogger }),
      server: server ?? { middlewareMode: true },
      plugins: [terrarium(options), ...plugins]
    });
  } finally {
    vi.unstubAllEnvs();
  }
};

describe("the Vite plugin", () => {
  let root: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "terrarium-vite-"));
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  describe("in vite dev", () => {
    let url: string;
    let server: ViteDevServer;

    beforeAll(async () => {
      const ports = await sandboxPorts();

      url = `http://127.0.0.1:${String(ports.port)}`;
      server = await develop(root, {
        dir: "state",
        ...ports,
        accounts: {
          venue: {
            handle: "venue.example.com",
            records: (venue) => [
              {
                collection: NOTE,
                rkey: "menu",
                record: { text: `at ${venue.did}` }
              }
            ],
            lexicons: [
              {
                lexicon: 1,
                id: "dev.terrarium.test.table",
                defs: {
                  main: { type: "space", key: "any", collections: [NOTE] }
                }
              }
            ]
          }
        }
      });
    }, PROCESS_HOOK_MS);

    afterAll(async () => {
      await server.close();
    }, PROCESS_HOOK_MS);

    it("brings the sandbox up with the config's accounts and records, at the addresses the dev server's code looks them up by", async () => {
      const venue = await accountAt(url, "venue");

      await expect(
        (
          await fetch("https://venue.example.com/.well-known/atproto-did")
        ).text()
      ).resolves.toBe(venue.did);
      await expect(notesOf(venue.did)).resolves.toEqual([`at ${venue.did}`]);
    });

    it("publishes the config's lexicons, where a PDS looks a space type up", async () => {
      const venue = await accountAt(url, "venue");
      const answer = (await (
        await fetch(
          "https://mozilla.cloudflare-dns.com/dns-query?name=_lexicon.test.terrarium.dev&type=TXT",
          { headers: { accept: "application/dns-json" } }
        )
      ).json()) as { Answer?: { data: string }[] };

      expect(answer.Answer?.map(({ data }) => data)).toEqual([
        `"did=${venue.did}"`
      ]);
    });

    it("keeps the sandbox through a restart, and writes the config's records again", async () => {
      const venue = await accountAt(url, "venue");

      // The app changed the record while it ran.
      await fetch(`${url}/accounts/venue/records`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify([
          { collection: NOTE, rkey: "menu", record: { text: "changed" } }
        ])
      });
      vi.stubEnv("VITEST", undefined);

      try {
        await server.restart();
      } finally {
        vi.unstubAllEnvs();
      }

      await expect(isRunning(url)).resolves.toBe(true);
      await expect(notesOf(venue.did)).resolves.toEqual([`at ${venue.did}`]);
    }, 60_000);

    it("stops the sandbox it started when the dev server closes", async () => {
      await server.close();

      await expect(isRunning(url)).resolves.toBe(false);
    }, 30_000);
  });

  describe("with a sandbox already running", () => {
    let running: Server;
    /** The running sandbox's control API's port. */
    let port: number;

    beforeAll(async () => {
      const ports = await sandboxPorts();

      ({ port } = ports);
      running = await startServer(ports);
    }, PROCESS_HOOK_MS);

    afterAll(async () => {
      await running.close();
    }, PROCESS_HOOK_MS);

    it("gives it the config's accounts, and leaves it running for whatever else uses it", async () => {
      const server = await develop(root, {
        port,
        accounts: { alice: {} }
      });

      await server.close();

      expect(running.terrarium.account("alice")?.handle).toBe("alice.test");
      await expect(isRunning(running.url)).resolves.toBe(true);
    }, 60_000);

    // Every PDS fetches an OAuth client's metadata at the client's own address, which for an app under `vite dev` has to be inside the sandbox.
    it("puts the dev server inside it at the app's host while the dev server runs", async () => {
      await writeFile(
        join(root, "index.html"),
        "<!doctype html><title>Inside the sandbox</title>"
      );

      const devPort = await freePorts();
      const server = await develop(
        root,
        { port, app: "web.internal" },
        { host: "127.0.0.1", port: devPort, strictPort: true }
      );

      await server.listen();
      await vi.waitFor(() => {
        expect(running.apps.list()).toEqual([
          {
            host: "web.internal",
            url: `http://127.0.0.1:${String(devPort)}`
          }
        ]);
      });

      // Addressed to web.internal, as the browser asked for it, which Vite refuses unless it's one of its allowed hosts.
      const page = await running.terrarium.fetch(
        new Request("https://web.internal/")
      );

      await expect(page.text()).resolves.toContain("Inside the sandbox");

      await server.close();

      // A sandbox that outlives it has nothing at that host any more.
      expect(running.apps.list()).toEqual([]);
    }, 60_000);

    // Signing in sends the browser to the account's own server and back to the app, at two addresses that exist only inside the sandbox. A developer opens the dev server where they open any dev server, in whatever browser they use, so those two are translated at its door, and nothing else is: to the sandbox the app is still at its own host, as it will be when it's deployed.
    it("takes any browser through a sign-in at the dev server's own address", async () => {
      await running.terrarium.createAccount({ name: "alice" }).catch(() => {
        // Already there, from the test before.
      });

      const devPort = await freePorts();
      const server = await develop(
        root,
        { port, app: "web.internal" },
        { host: "127.0.0.1", port: devPort, strictPort: true },
        [
          {
            name: "an-oauth-client",
            configureServer({ middlewares }) {
              // The app, sending whoever signs in to their account's server, and that server's last word, sending them back: stood in for by the app itself, at another of its sandbox addresses.
              middlewares.use("/sign-in", (_, response) => {
                response
                  .writeHead(302, {
                    location:
                      "https://alice.terrarium.test/oauth/authorize?request_uri=1"
                  })
                  .end();
              });
              middlewares.use("/back", (_, response) => {
                response
                  .writeHead(302, {
                    location: "https://web.internal/oauth/callback?code=1#top"
                  })
                  .end();
              });
            }
          }
        ]
      );

      await server.listen();
      await vi.waitFor(() => {
        expect(running.apps.list()).toHaveLength(1);
      });

      const local = `localhost:${String(devPort)}`;

      try {
        // Out: to the account's server, at a name every browser takes to be this machine.
        await expect(browse(devPort, local, "/sign-in")).resolves.toMatchObject(
          {
            status: 302,
            location: `http://alice.terrarium.test.${local}/oauth/authorize?request_uri=1`
          }
        );

        // There, the dev server answers with what the sandbox says at that host: alice's PDS, which says who it is.
        const described = await browse(
          devPort,
          `alice.terrarium.test.${local}`,
          "/xrpc/com.atproto.server.describeServer"
        );

        expect(described.status).toBe(200);
        expect(JSON.parse(described.body)).toMatchObject({
          did: running.terrarium.account("alice")?.did
        });

        // Back: a redirect to the app's sandbox host, from one of the sandbox's own, lands on the dev server's address, with everything the redirect carried.
        await expect(
          browse(devPort, `web.internal.${local}`, "/back")
        ).resolves.toMatchObject({
          status: 302,
          location: `http://${local}/oauth/callback?code=1#top`
        });

        // A browser on the sandbox's proxy, and every PDS, ask for the app by its sandbox host, where those addresses are real: nothing is translated for them.
        const inside = await running.terrarium.fetch(
          new Request("https://web.internal/sign-in", { redirect: "manual" })
        );

        expect(inside.headers.get("location")).toBe(
          "https://alice.terrarium.test/oauth/authorize?request_uri=1"
        );
      } finally {
        await server.close();
      }
    }, 60_000);

    // Not every sign-in is a redirect. An app's page may ask its server for the account's authorize URL and go there itself, as `@svelte-atproto/oauth`'s `oauthLogin` does, and the reference PDS's page goes on to its own address the same way once it's given consent. A browser outside the sandbox can't open either address, so the door has the page go where it would have been redirected to instead, and the sign-in ends where it began, at the dev server's own address, on either PDS.
    it.each<EngineName>(["cirrus", "reference"])(
      "takes any browser through a sign-in that a page's script starts, on %s",
      async (engine) => {
        if (engine === "reference" && !REFERENCE_BUILT) {
          throw new Error(
            "dist/reference-child.mjs is missing: build with `vp pack` before testing the reference PDS."
          );
        }

        const name = `${engine}-scripted`;
        const account =
          running.terrarium.account(name) ??
          (await running.terrarium.createAccount({
            name,
            ...(engine === "reference" && { engine })
          }));
        const devPort = await freePorts();
        const server = await develop(
          root,
          { port, app: "web.internal" },
          { host: "127.0.0.1", port: devPort, strictPort: true },
          [scriptedSignIn("web.internal", () => account)]
        );
        // An ordinary browser, on no proxy: the sandbox's addresses mean nothing to it.
        const browser = await chromium.launch();

        await server.listen();
        await vi.waitFor(() => {
          expect(running.apps.list()).toHaveLength(1);
        });

        try {
          const local = `localhost:${String(devPort)}`;
          const page = await browser.newPage();

          await page.goto(`http://${local}/`);
          await page.getByRole("button", { name: "Sign in" }).click();
          // Her PDS's own page, at the name the dev server answers for it under.
          await signIn(page, {
            ...account,
            endpoint: `http://${new URL(account.endpoint).hostname}.${local}`
          });

          expect(new URL(page.url()).host).toBe(local);
          await expect(page.locator("body").innerText()).resolves.toBe(
            `Signed in as ${account.did}`
          );

          // A browser on the sandbox's proxy asks for the app by its sandbox host, where those addresses are real: its page is the app's own, untouched.
          await expect(
            (
              await running.terrarium.fetch(
                new Request("https://web.internal/")
              )
            ).text()
          ).resolves.toBe(SCRIPTED_PAGE);
        } finally {
          await browser.close();
          await server.close();
        }
      },
      120_000
    );

    // From another device, the whole sign-in runs through tunnels, each at an address of its own: the app's page, the account's sign-in page, and back. A browser there can reach none of the sandbox's addresses, nor this machine's, so it has to be sent only to the tunnels', the PDS's opened as the sign-in first needs it. The app's page and the reference PDS's both send it on from their own scripts.
    it.each<EngineName>(["cirrus", "reference"])(
      "takes a browser through a sign-in at another set's addresses, and sends it nowhere else, on %s",
      async (engine) => {
        if (engine === "reference" && !REFERENCE_BUILT) {
          throw new Error(
            "dist/reference-child.mjs is missing: build with `vp pack` before testing the reference PDS."
          );
        }

        const name = `${engine}-scripted`;
        const account =
          running.terrarium.account(name) ??
          (await running.terrarium.createAccount({
            name,
            ...(engine === "reference" && { engine })
          }));
        const pds = new URL(account.endpoint).hostname;
        const devPort = await freePorts();
        const sets = faceSets();
        const server = await develop(
          root,
          { port, app: "web.internal" },
          { host: "127.0.0.1", port: devPort, strictPort: true },
          [
            scriptedSignIn("web.internal", () => account),
            atFaces(running.url, sets)
          ]
        );

        await server.listen();
        await vi.waitFor(() => {
          expect(running.apps.list()).toHaveLength(1);
        });

        await using tunnel = await standIn(devPort, TUNNELS);
        const set = tunnels(tunnel.port, [], { secure: true });
        const browser = await chromium.launch(TUNNELLED_CHROMIUM);

        // oxlint-disable-next-line eslint/no-unused-vars -- held for its scope, which is what `using` is for.
        using _added = sets.add(set, anyone);

        try {
          const page = await browser.newPage({ ignoreHTTPSErrors: true });
          const visited: string[] = [];

          page.on("request", (request) => {
            if (request.isNavigationRequest()) {
              visited.push(request.url());
            }
          });

          await page.goto(set.app);
          await page.getByRole("button", { name: "Sign in" }).click();
          // Her PDS's own page, at the address its tunnel was given when the app's page went there.
          await signIn(page, {
            ...account,
            endpoint:
              tunnels(tunnel.port, [pds], { secure: true }).origin(pds) ?? ""
          });

          const at = [set.app, set.origin(pds)];

          expect(new URL(page.url()).origin).toBe(set.app);
          await expect(page.locator("body").innerText()).resolves.toBe(
            `Signed in as ${account.did}`
          );
          expect(set.opened).toEqual([pds]);
          expect(
            visited.filter((url) => !at.includes(new URL(url).origin))
          ).toEqual([]);
          // Sent on by a page's script, by way of the door's path.
          expect(
            visited.some((url) => new URL(url).pathname === "/@terrarium/go")
          ).toBe(true);
        } finally {
          await browser.close();
          await server.close();
        }
      },
      120_000
    );

    // Through a tunnel, hot reloading's WebSocket opens at the tunnel's address: a host Vite doesn't know, so refuses, and where no middleware sees it. The door's step lets it in as one from this machine, and only at a set's address.
    it("connects hot reloading through another set's address, while Vite still refuses a host in no set", async () => {
      const hot = join(root, "hot");

      await mkdir(hot, { recursive: true });
      await writeFile(
        join(hot, "index.html"),
        "<!doctype html><html><head><title>Hot</title></head><body></body></html>"
      );

      const devPort = await freePorts();
      const sets = faceSets();
      const server = await develop(
        hot,
        { port, app: "web.internal" },
        { host: "127.0.0.1", port: devPort, strictPort: true },
        [atFaces(running.url, sets)]
      );

      await server.listen();
      await vi.waitFor(() => {
        expect(running.apps.list()).toHaveLength(1);
      });

      await using tunnel = await standIn(devPort, TUNNELS);
      const browser = await chromium.launch(TUNNELLED_CHROMIUM);

      // oxlint-disable-next-line eslint/no-unused-vars -- held for its scope, which is what `using` is for.
      using _added = sets.add(
        tunnels(tunnel.port, [], { secure: true }),
        anyone
      );

      try {
        const app = `app.${TUNNELS}:${String(tunnel.port)}`;
        const page = await browser.newPage({ ignoreHTTPSErrors: true });
        const opened: string[] = [];
        const connected: string[] = [];

        page.on("websocket", (socket) => {
          opened.push(new URL(socket.url()).host);
          socket.on("framereceived", ({ payload }) => {
            if (String(payload).includes('"type":"connected"')) {
              connected.push(new URL(socket.url()).host);
            }
          });
        });

        await page.goto(`https://${app}/`);
        await vi.waitFor(
          () => {
            expect(connected).toEqual([app]);
          },
          { timeout: 15_000 }
        );
        // At the tunnel's address, not by Vite's fallback straight to the dev server's own.
        expect(opened).toEqual([app]);

        const stranger = await page.goto(
          `https://stranger.${TUNNELS}:${String(tunnel.port)}/`
        );

        expect(stranger?.status()).toBe(403);
      } finally {
        await browser.close();
        await server.close();
      }
    }, 60_000);

    // The whole of what a teammate does with a shared link, in a real browser: nothing until they're invited and the developer admits them, then the app, a sign-in at the account's own address (each a host of its own, which a cookie doesn't span, so the gate hands them a pass each way), hot reloading, and nothing again once they're let go.
    it.each<EngineName>(["cirrus", "reference"])(
      "lets a viewer in by invitation and the host's approval, through a sign-in at another of the share's addresses and hot reloading, on %s",
      async (engine) => {
        if (engine === "reference" && !REFERENCE_BUILT) {
          throw new Error(
            "dist/reference-child.mjs is missing: build with `vp pack` before testing the reference PDS."
          );
        }

        const name = `${engine}-scripted`;
        const account =
          running.terrarium.account(name) ??
          (await running.terrarium.createAccount({
            name,
            ...(engine === "reference" && { engine })
          }));
        const pds = new URL(account.endpoint).hostname;

        await writeFile(
          join(root, "hot.html"),
          "<!doctype html><html><head><title>Hot</title></head><body></body></html>"
        );

        const devPort = await freePorts();
        const sets = faceSets();
        /** Every request that reached the dev server's middlewares, as they read it. */
        const reached: string[] = [];
        const server = await develop(
          root,
          { port, app: "web.internal" },
          { host: "127.0.0.1", port: devPort, strictPort: true },
          [
            atFaces(running.url, sets),
            {
              name: "what-reaches-the-app",
              configureServer({ middlewares }) {
                middlewares.use((request, _, next) => {
                  reached.push(
                    `${request.url ?? ""} ${request.rawHeaders.join(" ")}`
                  );
                  next();
                });
              }
            },
            scriptedSignIn("web.internal", () => account)
          ]
        );

        await server.listen();
        await vi.waitFor(() => {
          expect(running.apps.list()).toHaveLength(1);
        });

        await using tunnel = await standIn(devPort, TUNNELS);
        const set = tunnels(tunnel.port, [], { secure: true });
        const knocked: Viewer[] = [];
        await using shared = share({
          sets,
          faces: async () => ({
            ...set,
            async [Symbol.asyncDispose]() {
              // The stand-in is let go of above.
            }
          }),
          on: (event) => {
            if (event.type === "knocking") {
              knocked.push(event.viewer);
            }
          }
        });

        await shared.open();

        const browser = await chromium.launch(TUNNELLED_CHROMIUM);

        try {
          const page = await browser.newPage({ ignoreHTTPSErrors: true });
          const hot: { host: string; connected: boolean; closed: boolean }[] =
            [];

          page.on("websocket", (socket) => {
            const seen = {
              host: new URL(socket.url()).host,
              connected: false,
              closed: false
            };

            hot.push(seen);
            socket.on("framereceived", ({ payload }) => {
              if (String(payload).includes('"type":"connected"')) {
                seen.connected = true;
              }
            });
            socket.on("close", () => {
              seen.closed = true;
            });
          });

          // Before an invitation: nothing, not the app, not Vite's client with its token, not the project's files, not hot reloading.
          for (const path of [
            "/",
            "/@vite/client",
            `/@fs/${root.replaceAll("\\", "/")}/hot.html`,
            "/hot.html"
          ]) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- one page after another.
            const refused = await page.goto(`${set.app}${path}`);

            expect(refused?.status()).toBe(403);
          }

          await expect(
            page.evaluate(
              async (url) =>
                new Promise((resolve) => {
                  const socket = new WebSocket(url, "vite-hmr");

                  socket.addEventListener("open", () => {
                    resolve("open");
                  });
                  socket.addEventListener("error", () => {
                    resolve("refused");
                  });
                }),
              `${set.app.replace("https:", "wss:")}/?token=any`
            )
          ).resolves.toBe("refused");
          expect(reached).toEqual([]);

          await page.goto(shared.invite().url);
          await page.getByLabel("Your name").fill("A teammate");
          await page.getByRole("button", { name: "Ask to join" }).click();
          await page.getByText("Waiting to be let in").waitFor();
          await vi.waitFor(() => {
            expect(knocked).toHaveLength(1);
          });
          expect(knocked[0]).toMatchObject({
            identity: { kind: "named", name: "A teammate" },
            userAgent: expect.stringContaining("Chrome")
          });

          shared.admit(knocked[0]?.id ?? 0);
          await page.waitForURL(`${set.app}/`, { timeout: 10_000 });

          await page.getByRole("button", { name: "Sign in" }).click();
          await signIn(page, {
            ...account,
            endpoint:
              tunnels(tunnel.port, [pds], { secure: true }).origin(pds) ?? ""
          });

          expect(new URL(page.url()).origin).toBe(set.app);
          await expect(page.locator("body").innerText()).resolves.toBe(
            `Signed in as ${account.did}`
          );

          await page.goto(`${set.app}/hot.html`);
          await vi.waitFor(
            () => {
              expect(hot.filter(({ connected }) => connected)).toMatchObject([
                { host: new URL(set.app).host }
              ]);
            },
            { timeout: 15_000 }
          );

          // Nothing of the gate's ever reached the app.
          expect(
            reached.filter(
              (seen) =>
                seen.includes("terrarium-pass") ||
                seen.includes("__Host-terrarium")
            )
          ).toEqual([]);

          shared.revoke(knocked[0]?.id ?? 0);
          await vi.waitFor(() => {
            expect(hot.every(({ closed }) => closed)).toBe(true);
          });
          await expect(
            page.goto(`${set.app}/hot.html`).then((answer) => answer?.status())
          ).resolves.toBe(403);
        } finally {
          await browser.close();
          await server.close();
        }
      },
      120_000
    );

    // The way a developer shares: the plugin's option opens a share when the dev server starts, and the terminal's shortcuts, beside Vite's own, invite, admit, and stop and start it again. Each prints what a developer needs, the invitation to give out and who knocked, and never a secret of the gate's. cloudflared isn't run: a stand-in prints what it prints, and the stand-in for tunnels carries the browser to the dev server as Cloudflare would.
    it("shares the dev server through cloudflared from its option and from the terminal's shortcuts, saying who knocked, and never a secret", async () => {
      const devPort = await freePorts();
      const lines: string[] = [];
      const logger = createLogger("info");
      const said = (message: string): void => {
        lines.push(stripVTControlCharacters(message));
      };

      logger.info = said;
      logger.warn = said;
      logger.error = said;

      await writeFile(
        join(root, "index.html"),
        "<!doctype html><title>Shared</title>"
      );

      const work = await mkdtemp(join(tmpdir(), "terrarium-share-"));
      const log = join(work, "cloudflared.log");
      // Set by hand: the stand-in is started by the dev server, after `develop` has put the environment back.
      process.env["FAKE_CLOUDFLARED_LOG"] = log;

      const server = await develop(
        root,
        {
          port,
          app: "web.internal",
          share: { cloudflared: [process.execPath, FAKE_CLOUDFLARED] }
        },
        { host: "127.0.0.1", port: devPort, strictPort: true },
        [],
        logger
      );
      await using tunnel = await standIn(devPort, "trycloudflare.com");
      const browser = await chromium.launch({
        args: [
          `--host-resolver-rules=MAP *.trycloudflare.com 127.0.0.1:${String(tunnel.port)}`
        ]
      });
      /** Each cloudflared started, as it saw itself. */
      const started = (): { args: string[]; pid: number }[] =>
        readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { args: string[]; pid: number });
      const invitations = (): string[] =>
        lines.flatMap(
          (line) =>
            /https:\/\/[a-z0-9-]+\.trycloudflare\.com\/@terrarium\/join\?invite=[\w-]+/u.exec(
              line
            ) ?? []
        );
      const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
      const ci = process.env["CI"];

      try {
        await server.listen();
        await vi.waitFor(
          () => {
            expect(invitations()).toHaveLength(1);
          },
          { timeout: 15_000 }
        );
        expect(started()[0]?.args).toEqual([
          "tunnel",
          "--no-autoupdate",
          "--url",
          `http://127.0.0.1:${String(devPort)}`
        ]);

        const page = await browser.newPage({ ignoreHTTPSErrors: true });

        expect(lines.join("\n")).toContain(
          "(an invitation, good for anyone you admit, while the share is open:"
        );
        await page.goto(invitations()[0] ?? "");
        await page.getByLabel("Your name").fill("A teammate");
        await page.getByRole("button", { name: "Ask to join" }).click();
        await vi.waitFor(() => {
          expect(lines.join("\n")).toMatch(
            /viewer 1 \("A teammate", as they typed it: not checked\) knocked on the share: .*HeadlessChrome.*, from 127\.0\.0\.1 \(as reported by the tunnel\)\. Admit or deny them through the plugin's api/u
          );
        });

        // As a terminal a person is at, where Vite binds its shortcuts, and the share's beside them.
        Object.defineProperty(process.stdin, "isTTY", {
          value: true,
          configurable: true
        });
        delete process.env["CI"];
        server.bindCLIShortcuts({ print: false });

        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Vite's own record of its shortcuts, where a key a person presses arrives.
        const terminal = (
          server as unknown as { _shortcutsState?: { rl: Interface } }
        )._shortcutsState?.rl;
        /** Press `key` and enter, once Vite has finished with the key before: it ignores one pressed while it's still acting on another. */
        const press = async (key: string): Promise<void> => {
          await tick();
          terminal?.emit("line", key);
        };

        await press("h");
        await vi.waitFor(() => {
          expect(lines).toEqual(
            expect.arrayContaining([
              expect.stringContaining(
                "s + enter to share the dev server through a tunnel, or stop sharing it"
              ),
              expect.stringContaining(
                "i + enter to invite someone else to the share"
              ),
              expect.stringContaining(
                "a + enter to admit whoever knocked on the share first"
              ),
              expect.stringContaining(
                "d + enter to deny whoever knocked on the share first"
              ),
              // Vite's own are still there.
              expect.stringContaining("r + enter to restart the server")
            ])
          );
        });

        await press("a");
        await vi.waitFor(() => {
          expect(lines.join("\n")).toContain(
            'viewer 1 ("A teammate", as they typed it: not checked) is in'
          );
        });
        await page.waitForURL(
          (url) =>
            url.pathname === "/" && url.hostname.endsWith(".trycloudflare.com"),
          { timeout: 10_000 }
        );

        await press("i");
        await vi.waitFor(() => {
          expect(invitations()).toHaveLength(2);
        });

        expect((await page.reload())?.status()).toBe(200);

        // A restart, as an edited config brings, keeps the share: the viewer is still in, through the same tunnel.
        vi.stubEnv("VITEST", undefined);

        try {
          await server.restart();
        } finally {
          vi.unstubAllEnvs();
        }

        expect((await page.reload())?.status()).toBe(200);
        expect(started()).toHaveLength(1);

        // Stopped: every tunnel is gone, and so is everyone it let in.
        await press("s");
        await vi.waitFor(() => {
          expect(lines.join("\n")).toContain("the share is closed");
        });
        expect(started().filter(({ pid }) => alive(pid))).toEqual([]);
        expect((await page.reload())?.status()).toBe(403);

        // And shared again, at an address of its own.
        await press("s");
        await vi.waitFor(() => {
          expect(invitations()).toHaveLength(3);
        });
        expect(new URL(invitations()[2] ?? "").host).not.toBe(
          new URL(invitations()[0] ?? "").host
        );

        const api = server.config.plugins.find(
          ({ name }) => name === "terrarium"
        )?.api as { share: Sharing } | undefined;

        expect(api?.share.current?.state).toBe("open");
      } finally {
        if (tty === undefined) {
          Reflect.deleteProperty(process.stdin, "isTTY");
        } else {
          Object.defineProperty(process.stdin, "isTTY", tty);
        }

        if (ci !== undefined) {
          process.env["CI"] = ci;
        }

        await browser.close();
        await server.close();
        delete process.env["FAKE_CLOUDFLARED_LOG"];
      }

      // Closed with the dev server: no cloudflared left running.
      expect(started()).toHaveLength(2);
      expect(started().filter(({ pid }) => alive(pid))).toEqual([]);
      // Nothing of the gate's secrets but the invitations ever printed.
      expect(
        lines.filter(
          (line) =>
            line.includes("__Host-terrarium") || line.includes("terrarium-pass")
        )
      ).toEqual([]);
      await rm(work, { recursive: true, force: true });
    }, 120_000);

    // A Worker's requests are made in workerd, which nothing the plugin does to the dev server's own process reaches. So the Worker's entry, as `@cloudflare/vite-plugin` writes it, is made to point the Worker's `fetch` at the sandbox before the Worker's own code runs.
    it("points a Worker under @cloudflare/vite-plugin at the sandbox, first thing in its entry", async () => {
      const server = await develop(
        root,
        { port, unowned: "refuse" },
        undefined,
        [
          {
            // The entry that plugin makes for a Worker, which imports the Worker's own.
            name: "stands-in-for-cloudflare",
            resolveId: (id) =>
              id === "virtual:cloudflare/worker-entry" ? `\0${id}` : undefined,
            load: (id) =>
              id === "\0virtual:cloudflare/worker-entry"
                ? "export default { fetch: () => new Response() };"
                : undefined
          }
        ]
      );

      try {
        const entry = await server.environments.ssr.transformRequest(
          "virtual:cloudflare/worker-entry"
        );
        const code = entry?.code ?? "";
        const enter = await server.environments.ssr.transformRequest(
          "virtual:terrarium/enter"
        );

        // Imported, and before the Worker's own code: a module of the Worker's may keep hold of `fetch` as it loads.
        expect(code).toContain("virtual:terrarium/enter");
        expect(code.indexOf("virtual:terrarium/enter")).toBeLessThan(
          code.indexOf("new Response()")
        );
        // At the sandbox the dev server is using, with what the config says of addresses that aren't the sandbox's.
        expect(enter?.code).toContain(
          JSON.stringify({ control: running.url, unowned: "refuse" })
        );
      } finally {
        await server.close();
      }
    }, 60_000);

    it("says so when a dev server in middleware mode, which has no address of its own, is asked to go inside it", async () => {
      await expect(
        develop(root, { port, app: "web.internal" })
      ).rejects.toThrow(
        /in middleware mode, where it has no address of its own/u
      );
    });
  });

  it("leaves Vitest's own server alone", async () => {
    const ports = await sandboxPorts();
    const server = await createServer({
      configFile: false,
      root,
      logLevel: "silent",
      server: { middlewareMode: true },
      plugins: [terrarium(ports)]
    });

    try {
      await expect(
        isRunning(`http://127.0.0.1:${String(ports.port)}`)
      ).resolves.toBe(false);
    } finally {
      await server.close();
    }
  }, 60_000);
});

describe("the config's accounts", () => {
  let server: Server;

  beforeAll(async () => {
    server = await startServer(await sandboxPorts());
    // Made here, not by the tests' first `provision`: starting her PDS can take seconds on a loaded machine, and isn't what they check.
    await server.terrarium.createAccount({ name: "alice" });
  }, PROCESS_HOOK_MS);

  afterAll(async () => {
    await server.close();
  }, PROCESS_HOOK_MS);

  const notes = async (): Promise<string[]> => {
    const alice = server.terrarium.account("alice");
    const response = await server.terrarium.fetch(
      new Request(
        `${alice?.endpoint ?? ""}/xrpc/com.atproto.repo.listRecords?repo=${alice?.did ?? ""}&collection=${NOTE}`
      )
    );

    return ((await response.json()) as Listed).records.map(
      ({ value }) => value.text
    );
  };

  it("replace what's there by rkey, so applying the config again changes what changed and adds nothing", async () => {
    await provision(server.url, {
      alice: {
        records: [{ collection: NOTE, rkey: "a", record: { text: "first" } }]
      }
    });
    await provision(server.url, {
      alice: {
        records: [{ collection: NOTE, rkey: "a", record: { text: "edited" } }]
      }
    });

    await expect(notes()).resolves.toEqual(["edited"]);
  });

  it("refuse a record without an rkey, which would be added again every time", async () => {
    await expect(
      provision(server.url, {
        alice: { records: [{ collection: NOTE, record: { text: "again" } }] }
      })
    ).rejects.toThrow(`alice's ${NOTE} record has no rkey.`);
  });
});

describe("reading a Vite config", () => {
  const fixtures = join(import.meta.dirname, "fixtures");

  it("finds the plugin's options, however it's nested, with its directory relative to the config", async () => {
    await expect(loadConfig(join(fixtures, "vite.config.ts"))).resolves.toEqual(
      {
        dir: join(fixtures, "state"),
        port: 2680,
        accounts: { alice: {}, venue: { handle: "venue.example.com" } }
      }
    );
  });

  it("is nothing where there's no Vite config", async () => {
    const empty = await mkdtemp(join(tmpdir(), "terrarium-no-config-"));

    try {
      await expect(loadConfig(undefined, empty)).resolves.toBeUndefined();
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });
});
