import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes
} from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse
} from "node:http";
import { connect, type Socket } from "node:net";
import { buffer } from "node:stream/consumers";
import {
  createServer as createTlsServer,
  type Server as TlsServer
} from "node:tls";
import forge from "node-forge";
import * as v from "valibot";
import { WebSocketServer, type WebSocket } from "ws";
import type { Apps } from "./apps";
import { observe } from "./events";
import { replaceFile } from "./files";
import { DOH_HOSTS, JETSTREAM_HOSTS, refuse, type Unowned } from "./hosts";
import { refusal } from "./jetstream-v2";
import { once } from "./lifetime";
import { answering } from "./serve";
import type { Terrarium } from "./terrarium";

/**
 * An HTTP proxy for browsers, so someone on the LAN can use the sandbox from a real browser rather than one Playwright drives: a PDS's sign-in page at `https://<name>.terrarium.test`, an app mounted at `.internal`, Jetstream at Bluesky's own addresses. A browser can't resolve those names or trust a certificate for them, but one told to use this proxy never resolves them, and `terrarium browser` starts Chrome trusting this proxy's certificates in a profile of its own.
 *
 * What the sandbox answers is decrypted with a certificate made for that host, signed by a certificate authority Terrarium makes once and keeps, and handed to the sandbox. Everything else is tunnelled to where it was going, untouched.
 */

export interface ProxyOptions {
  readonly host: string;
  /** The port to listen on, or 0 for any free one. */
  readonly port: number;
  /** Where to keep the certificate authority, so a browser that trusts it keeps trusting it after a restart. A new one each time when left out. */
  readonly file?: string | undefined;
  /** Take a WebSocket opened to Jetstream. */
  readonly upgrade: (url: URL, socket: WebSocket) => void;
  /** Apps running elsewhere, to carry a WebSocket opened to one through to. */
  readonly apps?: Pick<Apps, "upgrade">;
  /** What to do with a request for anywhere the sandbox doesn't own: send it there (the default), as a browser's proxy does, or refuse it with a 502, for a server that must never leave the sandbox. */
  readonly unowned?: Unowned;
  /** What the sandbox's event log calls whoever uses this proxy: `proxy` when left out. */
  readonly from?: string;
}

export interface Proxy extends AsyncDisposable {
  readonly url: string;
  /** The SHA-256 hashes (base64) of the authority's public key and the key every host's certificate shares: what Chrome's `--ignore-certificate-errors-spki-list` takes. */
  readonly spki: readonly string[];
  /** The authority's certificate, PEM, for anyone who'd rather install it than use `terrarium browser`. */
  readonly ca: string;
  /** What it does with a request for anywhere the sandbox doesn't own. */
  readonly unowned: Unowned;
  close(): Promise<void>;
}

const authoritySchema = v.object({
  caKey: v.string(),
  caCert: v.string(),
  hostKey: v.string()
});

type Authority = v.InferOutput<typeof authoritySchema>;

const newKeyPair = (): { privateKey: string; publicKey: string } =>
  generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" }
  });

/** A positive serial number, as certificates need, whose first byte is never zero. DER wants an integer in its shortest form, node-forge drops only one needless zero byte from the front of the hex it's given, and OpenSSL refuses a certificate whose serial still has one (`illegal padding`): sixteen random bytes begin with two once in 65,536, which took down whichever connection that certificate was made for. */
const serial = (): string => {
  const bytes = randomBytes(16);

  // 0x40 to 0x7f: the top bit clear, so it's positive, and the next set, so it's never zero.
  bytes[0] = ((bytes[0] ?? 0) & 0x7f) | 0x40;

  return bytes.toString("hex");
};

const DAY = 24 * 60 * 60 * 1000;

const newAuthority = (): Authority => {
  const ca = newKeyPair();
  const cert = forge.pki.createCertificate();
  const name = [
    { name: "commonName", value: "Terrarium sandbox" },
    { name: "organizationName", value: "Terrarium" }
  ];

  cert.publicKey = forge.pki.publicKeyFromPem(ca.publicKey);
  cert.serialNumber = serial();
  cert.validity.notBefore = new Date(Date.now() - DAY);
  cert.validity.notAfter = new Date(Date.now() + 10 * 365 * DAY);
  cert.setSubject(name);
  cert.setIssuer(name);
  cert.setExtensions([
    { name: "basicConstraints", cA: true, critical: true },
    { name: "keyUsage", keyCertSign: true, cRLSign: true, critical: true },
    { name: "subjectKeyIdentifier" }
  ]);
  cert.sign(
    forge.pki.privateKeyFromPem(ca.privateKey),
    forge.md.sha256.create()
  );

  return {
    caKey: ca.privateKey,
    caCert: forge.pki.certificateToPem(cert),
    hostKey: newKeyPair().privateKey
  };
};

const loadAuthority = async (file: string | undefined): Promise<Authority> => {
  const saved =
    file === undefined
      ? undefined
      : await readFile(file, "utf8").catch(() => undefined);

  if (saved !== undefined) {
    return v.parse(authoritySchema, JSON.parse(saved));
  }

  const authority = newAuthority();

  if (file !== undefined) {
    await replaceFile(file, () => JSON.stringify(authority, null, 2));
  }

  return authority;
};

/** A certificate for one host, signed by the authority. */
const certificateFor = (authority: Authority, hostname: string): string => {
  const ca = forge.pki.certificateFromPem(authority.caCert);
  const cert = forge.pki.createCertificate();
  const isIp = /^[\d.]+$/u.test(hostname) || hostname.includes(":");

  cert.publicKey = forge.pki.setRsaPublicKey(
    forge.pki.privateKeyFromPem(authority.hostKey).n,
    forge.pki.privateKeyFromPem(authority.hostKey).e
  );
  cert.serialNumber = serial();
  cert.validity.notBefore = new Date(Date.now() - DAY);
  // Browsers refuse a server certificate that lasts longer than this.
  cert.validity.notAfter = new Date(Date.now() + 397 * DAY);
  cert.setSubject([{ name: "commonName", value: hostname }]);
  cert.setIssuer(ca.subject.attributes);
  cert.setExtensions([
    { name: "basicConstraints", cA: false },
    { name: "keyUsage", digitalSignature: true, keyEncipherment: true },
    { name: "extKeyUsage", serverAuth: true },
    {
      name: "subjectAltName",
      altNames: [
        isIp ? { type: 7, ip: hostname } : { type: 2, value: hostname }
      ]
    },
    {
      name: "authorityKeyIdentifier",
      keyIdentifier: ca.generateSubjectKeyIdentifier().getBytes()
    }
  ]);
  cert.sign(
    forge.pki.privateKeyFromPem(authority.caKey),
    forge.md.sha256.create()
  );

  return forge.pki.certificateToPem(cert);
};

const spkiHash = (pem: string): string =>
  createHash("sha256")
    .update(createPublicKey(pem).export({ type: "spki", format: "der" }))
    .digest("base64");

/** Headers that describe one hop, not the request. */
const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authorization",
  "transfer-encoding",
  "upgrade"
];

const toRequest = async (
  incoming: IncomingMessage,
  url: string
): Promise<Request> => {
  const headers = new Headers();

  for (const [name, value] of Object.entries(incoming.headers)) {
    if (HOP_BY_HOP.includes(name)) {
      continue;
    }

    for (const each of [value ?? []].flat()) {
      headers.append(name, each);
    }
  }

  const hasBody = incoming.method !== "GET" && incoming.method !== "HEAD";

  return new Request(url, {
    method: incoming.method ?? "GET",
    headers,
    redirect: "manual",
    ...(hasBody && { body: await buffer(incoming) })
  });
};

const send = async (
  outgoing: ServerResponse,
  response: Response
): Promise<void> => {
  const headers = new Headers(response.headers);
  const body = Buffer.from(await response.arrayBuffer());

  // The body here is already decoded, and its length is what it is now.
  headers.delete("content-encoding");
  headers.delete("transfer-encoding");
  headers.set("content-length", String(body.length));
  outgoing.writeHead(response.status, [...headers].flat());
  outgoing.end(body);
};

/** Send a request the sandbox doesn't own where it was going, as a proxy does. */
const upstream = async (request: Request): Promise<Response> => {
  try {
    return await fetch(request);
  } catch (error) {
    return new Response(
      `Terrarium's proxy couldn't reach ${new URL(request.url).origin} (${String(error)}).`,
      { status: 502 }
    );
  }
};

/** Answer one request, or hang up if that fails, as a proxy does. */
const respond = async (
  outgoing: ServerResponse,
  make: () => Promise<Response>
): Promise<void> => {
  try {
    await send(outgoing, await make());
  } catch {
    outgoing.destroy();
  }
};

export const startProxy = async (
  terrarium: Terrarium,
  {
    host,
    port,
    file,
    upgrade,
    apps,
    unowned = "network",
    from = "proxy"
  }: ProxyOptions
): Promise<Proxy> => {
  const authority = await loadAuthority(file);
  /**
   * What decrypts the connections tunnelled to each place the sandbox answers at: a TLS server of Node's own, listening nowhere, handed each connection, by its target. Not a `TLSSocket` made by hand, which never hears of a TLS error once its handshake is done: the connection is left open, the HTTP server inside never finishes another answer on it, and the browser waits on its next request forever. Such an error needn't even be the connection's own: OpenSSL keeps errors per thread, and one left behind by anything else in the process, as Mock Service Worker leaves one whenever `fetch` offers back the TLS session it made up, is taken as its own by whichever connection reads next. On a server of Node's the error ends the connection, as on any HTTPS server, and a browser sends again the request it was waiting on there.
   */
  const decrypters = new Map<string, TlsServer>();
  /** The host each decrypted connection was opened to, since a request on it names only its path. */
  const targets = new WeakMap<object, string>();
  /** The OpenSSL error that ended each decrypted connection that ended in one. */
  const failures = new WeakMap<object, string>();
  const sockets = new WebSocketServer({ noServer: true });
  /** Every connection a browser has opened a tunnel on, which the servers stop counting as theirs once it's a tunnel, so closing ends them itself. Otherwise closing waits for the browser to close each one, and forever for a tunnel whose far end hung up: that one isn't read any more, so a browser that says anything more on it before it goes is never heard to go. */
  const tunnels = new Set<Socket>();

  const decrypterFor = (hostname: string, target: string): TlsServer => {
    const found = decrypters.get(target);

    if (found) {
      return found;
    }

    const decrypter = createTlsServer({
      key: authority.hostKey,
      cert: `${certificateFor(authority, hostname)}${authority.caCert}`,
      ALPNProtocols: ["http/1.1"]
    });

    decrypter.on("secureConnection", (tls) => {
      tls.on("error", (error) => {
        // OpenSSL's, which says what it was about. A browser resetting the connection is a browser going away, not a failure.
        if ("library" in error) {
          failures.set(tls, error.message.trim());
        }

        tls.destroy();
      });
      targets.set(tls, target);
      // oxlint-disable-next-line eslint/no-use-before-define -- the server for what's inside, which these hand their connections to.
      inner.emit("connection", tls);
    });
    decrypters.set(target, decrypter);

    return decrypter;
  };

  /** Whether the sandbox answers anything at this host, so the proxy has to see inside its connections. A DNS-over-HTTPS service or a real domain an account holds as its handle is the sandbox's for some requests only, and the rest go on where they were going. */
  const intercepts = (hostname: string): boolean =>
    terrarium.owns(`https://${hostname}/`) ||
    DOH_HOSTS.has(hostname) ||
    terrarium.accounts().some(({ handle }) => handle === hostname);

  /** A request whose connection a TLS error ended before its answer reached the browser, in the log with what became of it, since the browser may send it again: handed on to whatever answers it, once, or not handed on at all. */
  const undelivered = (
    request: Request,
    handedOn: boolean,
    failure: string
  ): void => {
    const { origin, pathname } = new URL(request.url);

    terrarium.events.record({
      kind: "request",
      from,
      failed: true,
      data: {
        method: request.method,
        url: `${origin}${pathname}`,
        ms: 0,
        error: {
          name: "ConnectionFailed",
          message: handedOn
            ? `The connection to the browser failed before the answer reached it, after the request was handed on (${failure}).`
            : `The connection to the browser failed as the request came in, so it wasn't handed on, for the browser to send again (${failure}).`
        }
      }
    });
  };

  const answer = async (
    request: Request,
    outgoing: ServerResponse
  ): Promise<Response> => {
    // Handed on only once the read that brought it in is done with the connection. A TLS error left on this thread by anything else in the process is taken by that read after the request is already out of it, and ends the connection; a browser sends the request again on another, so whatever answers it has to hear it from there, not from here as well.
    await new Promise(setImmediate);

    const { socket } = outgoing;

    if (socket === null || socket.destroyed) {
      const failure = socket === null ? undefined : failures.get(socket);

      if (failure !== undefined) {
        undelivered(request, false, failure);
      }

      throw new Error("The connection ended before its request was handed on.");
    }

    // In flight until its answer has been written to the browser's connection, or the connection has closed: an answer the sandbox gave that never reached the browser is otherwise one the log says was answered.
    const release = terrarium.events.hold(request);

    outgoing.once("close", () => {
      release();

      const failure = failures.get(socket);

      if (failure !== undefined && !outgoing.writableFinished) {
        undelivered(request, true, failure);
      }
    });

    return terrarium.owns(request.url)
      ? terrarium.fetch(request, { from })
      : observe(terrarium.events, request, from, async (trace) => {
          trace.to = unowned === "refuse" ? "refused" : "network";

          return unowned === "refuse"
            ? new Response(refuse(request.url), { status: 502 })
            : upstream(request);
        });
  };
  /** A tunnel to somewhere the sandbox doesn't answer, opened or refused: what's said inside it isn't seen. */
  const tunnelled = (target: string, to: string, status: number): void => {
    terrarium.events.record({
      kind: "request",
      from,
      to,
      ...(status >= 400 && { failed: true }),
      data: { method: "CONNECT", url: `https://${target}`, status, ms: 0 }
    });
  };

  /** Requests inside the connections the proxy decrypts. */
  const inner = createServer((incoming, outgoing) => {
    const target = targets.get(incoming.socket) ?? "";

    void respond(outgoing, async () =>
      answer(
        await toRequest(incoming, `https://${target}${incoming.url ?? "/"}`),
        outgoing
      )
    );
  });

  inner.on("upgrade", (incoming, socket, head) => {
    const target = targets.get(incoming.socket) ?? "";
    const address = `wss://${target}${incoming.url ?? "/"}`;

    if (!URL.canParse(address)) {
      answering(incoming, socket).writeHead(400).end();

      return;
    }

    const url = new URL(address);

    if (JETSTREAM_HOSTS.has(url.hostname)) {
      // Over HTTP, before any socket opens, as Bluesky's refuses.
      if (refusal(terrarium.jetstream, url)) {
        const outgoing = answering(incoming, socket);

        void respond(outgoing, async () =>
          answer(
            await toRequest(
              incoming,
              `https://${target}${incoming.url ?? "/"}`
            ),
            outgoing
          )
        );

        return;
      }

      sockets.handleUpgrade(incoming, socket, head, (ws) => {
        // A frame that isn't one, say, which the socket closes itself for.
        ws.on("error", () => undefined);
        upgrade(url, ws);
      });

      return;
    }

    // An app's dev server, whose page keeps a socket open to it for hot reloading.
    if (!apps?.upgrade(url, incoming, socket, head)) {
      socket.destroy();
    }
  });

  const outer = createServer((incoming, outgoing) => {
    const path = incoming.url ?? "/";

    void respond(outgoing, async () => {
      // Asked for directly rather than as a proxy: the authority's certificate, for installing.
      if (path.startsWith("/")) {
        return path === "/ca.pem"
          ? new Response(authority.caCert, {
              headers: { "content-type": "application/x-pem-file" }
            })
          : new Response(
              "Terrarium's proxy for browsers. Start Chrome with `terrarium browser`, or install /ca.pem and use this as your HTTP and HTTPS proxy.",
              { headers: { "content-type": "text/plain" } }
            );
      }

      // A plain http:// request, in the absolute form proxies are sent.
      return answer(await toRequest(incoming, path), outgoing);
    });
  });

  // An idle connection is its client's to close, as the sandbox's own servers leave theirs (`./serve`): Node closes one after 6 seconds by default, and a connection with a request already waiting in it when its process is busy as that time runs out, which loses the request.
  inner.keepAliveTimeout = 0;
  outer.keepAliveTimeout = 0;

  outer.on("connect", (incoming: IncomingMessage, socket: Socket, head) => {
    tunnels.add(socket);
    socket.once("close", () => {
      tunnels.delete(socket);
    });
    socket.on("error", () => {
      socket.destroy();
    });

    const address = `https://${incoming.url ?? ""}`;

    if (!URL.canParse(address)) {
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");

      return;
    }

    const { hostname, port: targetPort } = new URL(address);

    if (!intercepts(hostname) && unowned === "refuse") {
      refuse(`https://${incoming.url ?? ""}`);
      tunnelled(incoming.url ?? "", "refused", 502);
      socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");

      return;
    }

    if (!intercepts(hostname)) {
      const tunnel = connect(Number(targetPort || 443), hostname, () => {
        tunnelled(incoming.url ?? "", "network", 200);
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        tunnel.write(head);
        tunnel.pipe(socket);
        socket.pipe(tunnel);
      });

      tunnel.on("error", () => {
        tunnelled(incoming.url ?? "", "network", 502);
        socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      });

      return;
    }

    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");

    if (head.length > 0) {
      socket.unshift(head);
    }

    decrypterFor(
      hostname,
      targetPort === "" ? hostname : `${hostname}:${targetPort}`
    ).emit("connection", socket);
  });

  await new Promise<void>((resolve, reject) => {
    outer.once("error", reject);
    outer.listen(port, host, resolve);
  });

  const address = outer.address();
  const close = once(
    async () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets.clients) {
          socket.terminate();
        }

        sockets.close();

        for (const socket of tunnels) {
          socket.destroy();
        }

        inner.closeAllConnections();
        outer.closeAllConnections();
        outer.close(() => {
          resolve();
        });
      })
  );

  return {
    url: `http://${host}:${String(typeof address === "object" && address !== null ? address.port : port)}`,
    spki: [spkiHash(authority.caCert), spkiHash(authority.hostKey)],
    ca: authority.caCert,
    unowned,
    close,
    [Symbol.asyncDispose]: close
  };
};
