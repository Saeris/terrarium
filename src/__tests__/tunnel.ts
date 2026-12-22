import { generateKeyPairSync } from "node:crypto";
import {
  createServer,
  request,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type RequestListener
} from "node:http";
import { createServer as createSecureServer } from "node:https";
import type { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import forge from "node-forge";
import type { Faces, Gate } from "../outside";
import type { Opening } from "../share";
import { freePorts } from "./ports";

/**
 * A stand-in for tunnels such as `cloudflared`'s, in front of what listens on this machine. A tunnel's public address is a name of its own, which it sends a request on with, as it was asked for, to the one port it was given: so does this, for every name it's asked for at its one port, each to where that name's tunnel leads. And it says what a tunnel says of its hop, that the browser asked over `https`, and from where. It carries WebSockets too, as a tunnel does.
 *
 * A browser is given it over `https` too, as a tunnel's address is, with a certificate it's told to ignore: over plain `http` at a name that isn't `localhost`, Chromium leaves out the `Sec-Fetch-*` headers the reference PDS's sign-in page wants, and keeps no `Secure` cookie.
 */

const DAY = 24 * 60 * 60 * 1000;

/** A certificate of its own for every name under `domain`, which nothing trusts. */
const certificate = (domain: string): { key: string; cert: string } => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" }
  });
  const cert = forge.pki.createCertificate();
  const name = [{ name: "commonName", value: `*.${domain}` }];

  cert.publicKey = forge.pki.publicKeyFromPem(publicKey);
  cert.serialNumber = "01";
  cert.validity.notBefore = new Date(Date.now() - DAY);
  cert.validity.notAfter = new Date(Date.now() + DAY);
  cert.setSubject(name);
  cert.setIssuer(name);
  cert.setExtensions([
    { name: "subjectAltName", altNames: [{ type: 2, value: `*.${domain}` }] }
  ]);
  cert.sign(forge.pki.privateKeyFromPem(privateKey), forge.md.sha256.create());

  return { key: privateKey, cert: forge.pki.certificateToPem(cert) };
};

export interface StandIn extends AsyncDisposable {
  readonly port: number;
}

/** What goes on to the dev server: everything the browser said, and what a tunnel adds, as Cloudflare's does. */
const onward = (incoming: IncomingMessage): IncomingHttpHeaders => ({
  ...incoming.headers,
  "x-forwarded-proto": "https",
  "x-forwarded-for": incoming.socket.remoteAddress ?? "127.0.0.1",
  "cf-connecting-ip": incoming.socket.remoteAddress ?? "127.0.0.1"
});

/** Headers that describe one hop, which this one says for itself. */
const HOP = new Set(["connection", "keep-alive", "transfer-encoding"]);

/** Where each address's tunnel leads: a port on this machine, by the address as a browser names it. */
export type Routes = (authority: string) => number | undefined;

/** A stand-in at a port of its own, with tunnels to where `routes` says: over `https` for the names under `secure`, or plain `http`. */
export const standIn = async (
  routes: Routes,
  secure?: string
): Promise<StandIn> => {
  const port = await freePorts();
  const upgraded = new Set<Duplex>();
  const handle: RequestListener = (incoming, outgoing) => {
    const target = routes(incoming.headers.host ?? "");

    // As Cloudflare says of a name no tunnel has.
    if (target === undefined) {
      outgoing.writeHead(530).end();

      return;
    }

    const asking = request(
      {
        host: "127.0.0.1",
        port: target,
        method: incoming.method,
        path: incoming.url,
        headers: onward(incoming)
      },
      (answer) => {
        const raw: string[] = [];

        for (let at = 0; at < answer.rawHeaders.length; at += 2) {
          const name = answer.rawHeaders[at] ?? "";

          if (!HOP.has(name.toLowerCase())) {
            raw.push(name, answer.rawHeaders[at + 1] ?? "");
          }
        }

        outgoing.writeHead(answer.statusCode ?? 502, raw);
        // Cut short on the way: so is what the browser gets.
        answer.on("error", () => {
          outgoing.destroy();
        });
        answer.pipe(outgoing);
      }
    );

    asking.on("error", () => {
      outgoing.writeHead(502).end();
    });
    incoming.pipe(asking);
  };
  const server =
    secure === undefined
      ? createServer(handle)
      : createSecureServer(certificate(secure), handle);

  server.on("upgrade", (incoming: IncomingMessage, socket: Duplex, head) => {
    const target = routes(incoming.headers.host ?? "");

    if (target === undefined) {
      socket.destroy();

      return;
    }

    const asking = request({
      host: "127.0.0.1",
      port: target,
      method: incoming.method,
      path: incoming.url,
      headers: onward(incoming)
    });

    upgraded.add(socket);
    socket.on("error", () => {
      asking.destroy();
    });
    asking.on("upgrade", (answer, upstream, early) => {
      const lines = [`HTTP/1.1 101 ${answer.statusMessage ?? ""}`];

      for (let at = 0; at < answer.rawHeaders.length; at += 2) {
        lines.push(
          `${answer.rawHeaders[at] ?? ""}: ${answer.rawHeaders[at + 1] ?? ""}`
        );
      }

      upgraded.add(upstream);
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      upstream.write(head);
      socket.write(early);
      upstream.pipe(socket).pipe(upstream);
      upstream.on("error", () => {
        socket.destroy();
      });
    });
    // Turned down: the browser hears so.
    asking.on("response", (answer) => {
      answer.resume();
      socket.end(
        `HTTP/1.1 ${String(answer.statusCode ?? 502)} ${answer.statusMessage ?? ""}\r\nconnection: close\r\n\r\n`
      );
    });
    asking.on("error", () => {
      socket.destroy();
    });
    asking.end();
  });

  await new Promise<void>((resolve) => {
    server.listen(port, "127.0.0.1", resolve);
  });

  return {
    port,
    async [Symbol.asyncDispose]() {
      for (const socket of upgraded) {
        socket.destroy();
      }

      server.closeAllConnections();
      await new Promise((resolve) => {
        server.close(resolve);
      });
    }
  };
};

/** A gate that lets anyone in, for tests of what the door does with a request once it's in. Only ever here: nothing of Terrarium's own may answer at a set's addresses without a gate that decides. */
export const anyone: Gate = {
  admit: (_, { faces }) => ({
    to: "enter",
    open: async (host) => faces.open(host),
    cross: (url) => url.href,
    hold: () => undefined
  })
};

export interface Tunnels extends Faces, AsyncDisposable {
  /** Every host a tunnel was opened for once the set was there, in order. */
  readonly opened: readonly string[];
}

interface Naming {
  /** What the tunnels' names are under. */
  readonly domain?: string;
  /** Whether they're reached over `https`. */
  readonly secure?: boolean;
}

/** The address a tunnel to `host` has through a stand-in at `port`. */
export const addressOf = (
  port: number,
  host: string,
  { domain = "tunnel.example", secure = false }: Naming = {}
): string =>
  `${secure ? "https" : "http"}://${host.replaceAll(".", "-")}.${domain}:${String(port)}`;

/** Where the tunnels of the sets below lead, for a stand-in to follow. */
export const switchboard = (): Map<string, number> => new Map();

/** Tunnels through a stand-in at `port`, which follows `board`, each leading to an entrance of its own: the app's at `app.<domain>`, and each other host's at a name of its own, as each tunnel has an address of its own. `hosts` have one from the start; any other is given one when it's asked for, after a moment, as a tunnel takes a moment to open. */
export const tunnels =
  (
    port: number,
    board: Map<string, number>,
    hosts: readonly string[] = [],
    naming: Naming = {}
  ) =>
  async ({ listen }: Pick<Opening, "listen">): Promise<Tunnels> => {
    const origins = new Map<string, string>();
    const opened: string[] = [];
    const ends = new Map<string | undefined, AsyncDisposable>();
    const opening = new Map<string, Promise<string>>();

    const give = async (host?: string): Promise<string> => {
      const origin = addressOf(port, host ?? "app", naming);
      const end = await listen(host);

      ends.set(host, end);

      board.set(new URL(origin).host, Number(new URL(end.target).port));

      if (host !== undefined) {
        origins.set(host, origin);
      }

      return origin;
    };

    const app = await give();

    for (const host of hosts) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one after another, in order.
      await give(host);
    }

    return {
      opened,
      app,
      origin: (host) => origins.get(host),
      async open(host) {
        opened.push(host);

        const giving = (async (): Promise<string> => {
          await delay(10);

          return give(host);
        })();

        opening.set(host, giving);

        return giving;
      },
      async close(host) {
        // One still opening is there to close in a moment.
        await opening.get(host)?.catch(() => undefined);
        opening.delete(host);

        const origin = origins.get(host);

        origins.delete(host);

        if (origin !== undefined) {
          board.delete(new URL(origin).host);
          await ends.get(host)?.[Symbol.asyncDispose]();
        }
      },
      host: (authority) =>
        [...origins].find(
          ([, origin]) => new URL(origin).host === authority
        )?.[0],
      async [Symbol.asyncDispose]() {
        for (const origin of [app, ...origins.values()]) {
          board.delete(new URL(origin).host);
        }
      }
    };
  };
