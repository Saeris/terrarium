import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import {
  createServer as createHttpServer,
  request,
  type IncomingHttpHeaders,
  type Server as HttpServer
} from "node:http";
import { request as httpsRequest } from "node:https";
import { createServer as createTcpServer, type Socket } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { connect as tlsConnect } from "node:tls";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { WebSocket, WebSocketServer } from "ws";
import { chromeFlags } from "../browser";
import { startServer, type Server } from "../server";
import type { Account } from "../terrarium";
import { sandboxPorts, type SandboxPorts } from "./ports";
import { PROCESS_HOOK_MS } from "./hooks";

/**
 * A hackathon on a LAN: one machine runs the sandbox, and everyone else develops against it from their own laptops. Their browsers reach PDS sign-in pages through the sandbox's proxy, trusting only the authority Terrarium made; their apps' dev servers reach the sandbox by its LAN address; and their apps, running on their own laptops, are put inside the sandbox so every PDS can reach them, as OAuth sign-ins, managing apps and syncers need.
 */

const REGISTER = fileURLToPath(
  new URL("../../dist/register.mjs", import.meta.url)
);
const NOTE = "dev.terrarium.test.note";
const JETSTREAM = "jetstream2.us-east.bsky.network";

/** An address this machine has on a network, as another laptop would reach it by. */
const lanAddress = Object.values(networkInterfaces())
  .flat()
  .find(
    (address) =>
      address?.family === "IPv4" &&
      !address.internal &&
      !address.address.startsWith("169.254.")
  )?.address;

interface Answer {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

/** A tunnel through the proxy to a host, as a browser opens one with CONNECT. */
const tunnel = async (proxy: string, target: string): Promise<Socket> =>
  new Promise((resolve, reject) => {
    const opening = request(proxy, { method: "CONNECT", path: target });

    opening.on("connect", (response, socket) => {
      if (response.statusCode === 200) {
        resolve(socket);
      } else {
        reject(new Error(`CONNECT ${target}: ${String(response.statusCode)}`));
      }
    });
    opening.on("error", reject);
    opening.end();
  });

/** An HTTPS request through the proxy, trusting only `ca`, as a browser started by `terrarium browser` does. */
const viaProxy = async (
  proxy: string,
  ca: string,
  url: string,
  headers: Record<string, string> = {}
): Promise<Answer> => {
  const { hostname, pathname, search } = new URL(url);
  const socket = await tunnel(proxy, `${hostname}:443`);

  return new Promise((resolve, reject) => {
    const asking = httpsRequest(
      {
        host: hostname,
        path: `${pathname}${search}`,
        headers,
        createConnection: () => tlsConnect({ socket, servername: hostname, ca })
      },
      (response) => {
        const chunks: Buffer[] = [];

        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString("utf8")
          });
        });
      }
    );

    asking.on("error", reject);
    asking.end();
  });
};

const listen = async (server: HttpServer): Promise<string> =>
  new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();

      resolve(
        `http://127.0.0.1:${String(typeof address === "object" && address ? address.port : 0)}`
      );
    });
  });

describe.skipIf(lanAddress === undefined)("the sandbox on a LAN", () => {
  let dir: string;
  let server: Server;
  let alice: Account;
  let bob: Account;
  let ports: SandboxPorts["ports"];
  let control: string;
  /** The browsers' proxy, at the sandbox's LAN address. */
  let proxy: string;
  /** A team's app, running on "their laptop": here, a port on this machine. */
  let app: HttpServer;
  let appUrl: string;
  const seen: {
    url: string;
    host: string | undefined;
    proto: string | undefined;
  }[] = [];

  const write = async (text: string): Promise<void> => {
    await server.terrarium.seed("alice", [
      {
        collection: NOTE,
        record: { text, createdAt: new Date().toISOString() }
      }
    ]);
  };
  /** What a Chrome started with `flags` and a profile of its own is shown at alice's PDS. */
  const visit = async (flags: string[]): Promise<unknown> => {
    const profile = await mkdtemp(join(tmpdir(), "terrarium-chrome-"));
    const context = await chromium.launchPersistentContext(profile, {
      args: flags
    });

    try {
      const page = await context.newPage();
      const response = await page.goto(
        `${alice.endpoint}/xrpc/com.atproto.server.describeServer`
      );

      return await response?.json();
    } finally {
      await context.close();
      // Windows can hold a closed Chrome's profile a moment longer; a profile left in the temporary directory proves nothing either way.
      await rm(profile, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 200
      }).catch(() => undefined);
    }
  };

  beforeAll(async () => {
    if (!existsSync(REGISTER)) {
      throw new Error(
        `${REGISTER} is missing: build with \`vp pack\` before testing the preload.`
      );
    }

    dir = await mkdtemp(join(tmpdir(), "terrarium-lan-"));
    const chosen = await sandboxPorts();

    ({ ports } = chosen);
    // Every address this machine has, as a sandbox for a room full of laptops would.
    server = await startServer({ dir, host: "0.0.0.0", ...chosen });
    control = `http://${lanAddress ?? ""}:${String(chosen.port)}`;
    proxy = `http://${lanAddress ?? ""}:${String(ports.proxy)}`;
    alice = await server.terrarium.createAccount({ name: "alice" });
    bob = await server.terrarium.createAccount({
      name: "bob",
      engine: "reference"
    });
    app = createHttpServer((incoming, outgoing) => {
      seen.push({
        url: incoming.url ?? "",
        host: incoming.headers["x-forwarded-host"]?.toString(),
        proto: incoming.headers["x-forwarded-proto"]?.toString()
      });
      outgoing.writeHead(200, { "content-type": "application/json" });
      outgoing.end(
        JSON.stringify({
          client_id: "https://team.internal/client-metadata.json"
        })
      );
    });
    appUrl = await listen(app);
  }, 120_000);

  afterAll(async () => {
    await new Promise((resolve) => {
      app.close(resolve);
    });
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }, PROCESS_HOOK_MS);

  it("lets a browser reach an account's PDS through its proxy, trusting only the authority it made", async () => {
    const described = await viaProxy(
      proxy,
      server.proxy.ca,
      `${alice.endpoint}/xrpc/com.atproto.server.describeServer`
    );

    expect(described.status).toBe(200);
    expect(JSON.parse(described.body)).toMatchObject({
      did: expect.stringMatching(/^did:/u)
    });

    // Without the authority, the certificate is no good: the trust is Terrarium's own, not something a browser already had.
    await expect(
      viaProxy(
        proxy,
        "-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----",
        `${alice.endpoint}/xrpc/com.atproto.server.describeServer`
      )
    ).rejects.toThrow();
  });

  // Every browser accepts compression. The reference PDS's sign-in page, shown as the bytes it was compressed to, is no sign-in page.
  it("shows a browser what the reference PDS answers, though the browser accepts compression", async () => {
    const metadata = await viaProxy(
      proxy,
      server.proxy.ca,
      `${bob.endpoint}/.well-known/oauth-authorization-server`,
      { "accept-encoding": "gzip, deflate, br, zstd" }
    );

    expect(metadata.status).toBe(200);
    expect(JSON.parse(metadata.body)).toMatchObject({ issuer: bob.endpoint });
  });

  it("is trusted by a Chrome started as `terrarium browser` starts it, with nothing installed", async () => {
    await expect(
      visit(chromeFlags(proxy, server.proxy.spki))
    ).resolves.toMatchObject({ did: expect.stringMatching(/^did:/u) });
    // On the proxy but without the trust, Chrome refuses the certificate, as it would any made up for a host.
    await expect(visit([`--proxy-server=${proxy}`])).rejects.toThrow(
      /ERR_CERT/u
    );
  }, 60_000);

  it("tells the browser launcher how to trust it, from the control API", async () => {
    const answer = (await (await fetch(`${control}/proxy`)).json()) as {
      port: number;
      spki: string[];
    };

    expect(answer.port).toBe(ports.proxy);
    expect(answer.spki).toHaveLength(2);
  });

  it("gives another laptop local addresses it can reach, rather than the 0.0.0.0 it listens on", async () => {
    const health = (await (await fetch(`${control}/health`)).json()) as {
      local: { plc: string; jetstream: string };
    };
    const account = (await (
      await fetch(`${control}/accounts/alice`)
    ).json()) as {
      local: string;
    };

    expect(health.local).toEqual({
      plc: `http://${lanAddress ?? ""}:${String(ports.plc)}`,
      jetstream: `ws://${lanAddress ?? ""}:${String(ports.jetstream)}/subscribe`
    });
    expect(account.local).toBe(
      `http://${lanAddress ?? ""}:${String(ports.pds)}`
    );

    // And her PDS answers there, as `curl` from that laptop would find it.
    const described = await fetch(
      `${account.local}/xrpc/com.atproto.server.describeServer`
    );

    expect(described.status).toBe(200);
  });

  it("lets another laptop reach the reference PDS at its local address too, as it does each Cirrus", async () => {
    const { local } = (await (
      await fetch(`${control}/accounts/${bob.name}`)
    ).json()) as { local: string };

    expect(new URL(local).hostname).toBe(lanAddress);
    expect(
      (await fetch(`${local}/xrpc/com.atproto.server.describeServer`)).status
    ).toBe(200);
  });

  it("passes everything it doesn't answer through untouched", async () => {
    // Something else on the network: whatever goes into the tunnel comes back out of it as it was, not decrypted and re-signed.
    const echo = createTcpServer((socket) => socket.pipe(socket));
    const port = await new Promise<number>((resolve) => {
      echo.listen(0, "127.0.0.1", () => {
        const address = echo.address();

        resolve(typeof address === "object" && address ? address.port : 0);
      });
    });
    const socket = await tunnel(proxy, `127.0.0.1:${String(port)}`);
    const echoed = await new Promise<string>((resolve) => {
      socket.once("data", (data: Buffer) => resolve(data.toString("utf8")));
      socket.write("not TLS at all");
    });

    socket.destroy();
    echo.close();
    expect(echoed).toBe("not TLS at all");
  });

  it("carries Jetstream to a browser at Bluesky's own address", async () => {
    const socket = await tunnel(proxy, `${JETSTREAM}:443`);
    const heard = new Promise<string>((resolve, reject) => {
      const subscriber = new WebSocket(
        `wss://${JETSTREAM}/subscribe?wantedDids=${alice.did}`,
        {
          createConnection: () =>
            tlsConnect({ socket, servername: JETSTREAM, ca: server.proxy.ca })
        }
      );

      subscriber.on("open", () => {
        void write("heard through the proxy");
      });
      subscriber.on("message", (data: Buffer) => {
        const event = JSON.parse(data.toString("utf8")) as {
          commit?: { record?: { text?: string } };
        };

        if (event.commit?.record?.text === "heard through the proxy") {
          subscriber.close();
          resolve(event.commit.record.text);
        }
      });
      subscriber.on("error", reject);
    });

    await expect(heard).resolves.toBe("heard through the proxy");
  }, 30_000);

  it("puts a team's app inside the sandbox, where every PDS and every browser on the proxy reach it", async () => {
    const added = await fetch(`${control}/apps`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ host: "team.internal", url: `${appUrl}/` })
    });

    expect(added.status).toBe(201);

    // As a PDS fetches an OAuth client's metadata.
    const fromPds = await server.terrarium.fetch(
      new Request("https://team.internal/client-metadata.json")
    );
    // As a browser on the proxy follows a redirect back to the app.
    const fromBrowser = await viaProxy(
      proxy,
      server.proxy.ca,
      "https://team.internal/callback?code=abc"
    );

    expect(fromPds.status).toBe(200);
    expect(fromBrowser.status).toBe(200);
    expect(seen).toEqual([
      { url: "/client-metadata.json", host: "team.internal", proto: "https" },
      { url: "/callback?code=abc", host: "team.internal", proto: "https" }
    ]);
    // Kept with the sandbox, so a restart doesn't drop every team's app.
    expect(JSON.parse(await readFile(join(dir, "apps.json"), "utf8"))).toEqual([
      { host: "team.internal", url: appUrl }
    ]);
  });

  // A dev server's page keeps a WebSocket open to it, for Vite's hot reloading and the tools an app's framework adds to the page. Without it, the page at the app's sandbox host never updates as the code changes.
  it("carries a WebSocket from a browser on the proxy to a team's app", async () => {
    let asked:
      | { url: string; host: string | undefined; forwarded: string | undefined }
      | undefined;
    const hmr = createHttpServer();
    const sockets = new WebSocketServer({ server: hmr });

    sockets.on("connection", (socket, incoming) => {
      asked = {
        url: incoming.url ?? "",
        // Vite checks the Host a hot-reloading socket is opened with, as it checks every request's.
        host: incoming.headers.host,
        forwarded: incoming.headers["x-forwarded-host"]?.toString()
      };
      socket.on("message", (data: Buffer) => {
        socket.send(`echo: ${data.toString("utf8")}`);
      });
    });

    await server.apps.add({ host: "hmr.internal", url: await listen(hmr) });

    const socket = await tunnel(proxy, "hmr.internal:443");
    const echoed = await new Promise<string>((resolve, reject) => {
      const client = new WebSocket("wss://hmr.internal/hmr?token=abc", {
        createConnection: () =>
          tlsConnect({
            socket,
            servername: "hmr.internal",
            ca: server.proxy.ca
          })
      });

      client.on("open", () => {
        client.send("ping");
      });
      client.on("message", (data: Buffer) => {
        client.close();
        resolve(data.toString("utf8"));
      });
      client.on("error", reject);
    });

    await server.apps.remove("hmr.internal");
    sockets.close();
    hmr.close();
    expect({ echoed, asked }).toEqual({
      echoed: "echo: ping",
      asked: {
        url: "/hmr?token=abc",
        host: "hmr.internal",
        forwarded: "hmr.internal"
      }
    });
  });

  it("won't put an app at a host that could exist outside the sandbox", async () => {
    const refused = await fetch(`${control}/apps`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ host: "example.com", url: appUrl })
    });

    expect(refused.status).toBe(400);
  });

  it("lets a dev server on another laptop reach it by its LAN address, kept off the network", async () => {
    const script = join(dir, "app.mjs");

    await writeFile(
      script,
      `
const did = process.argv[2];
const document = await (await fetch("https://plc.directory/" + did)).json();
console.log(JSON.stringify({ pds: document.service[0].serviceEndpoint }));
const socket = new WebSocket("wss://${JETSTREAM}/subscribe?wantedDids=" + did);
socket.addEventListener("open", () => console.log(JSON.stringify({ listening: true })));
socket.addEventListener("message", (event) => {
  if (JSON.parse(String(event.data)).commit?.record?.text === "heard on the LAN") {
    console.log(JSON.stringify({ heard: true }));
    process.exit(0);
  }
});
`
    );

    const child = spawn(
      process.execPath,
      ["--import", pathToFileURL(REGISTER).href, script, alice.did],
      {
        env: {
          ...process.env,
          TERRARIUM_URL: control,
          TERRARIUM_UNOWNED: "refuse"
        }
      }
    );
    const lines: unknown[] = [];
    let stderr = "";

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    for await (const line of createInterface({ input: child.stdout })) {
      const message = JSON.parse(line) as { listening?: boolean };

      lines.push(message);

      if (message.listening) {
        await write("heard on the LAN");
      }
    }

    expect({ lines, stderr }).toEqual({
      lines: [{ pds: alice.endpoint }, { listening: true }, { heard: true }],
      stderr: ""
    });
  }, 60_000);
});
