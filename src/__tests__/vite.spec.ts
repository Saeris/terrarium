import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createServer,
  type Plugin,
  type ServerOptions,
  type ViteDevServer
} from "vite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { loadConfig, provision, type TerrariumConfig } from "../config";
import { isRunning, startServer, type Server } from "../server";
import type { Account } from "../terrarium";
import { terrarium } from "../vite";
import { freePorts, sandboxPorts } from "./ports";
import { PROCESS_HOOK_MS } from "./hooks";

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

/** A dev server, as `vite dev` makes one: outside Vitest, which this file runs in. Without a port of its own unless it's given `server` options. */
const develop = async (
  root: string,
  options: TerrariumConfig,
  server?: ServerOptions,
  plugins: Plugin[] = []
): Promise<ViteDevServer> => {
  vi.stubEnv("VITEST", undefined);

  try {
    return await createServer({
      configFile: false,
      root,
      logLevel: "silent",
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
