import dns from "node:dns";
import nodeHttp, { type ClientRequest, type RequestOptions } from "node:http";
import nodeHttps from "node:https";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import tls from "node:tls";
import { callbackify } from "node:util";
import { passthrough } from "msw";
import { http } from "msw/http";
import { setupServer } from "msw/node";
import { ws } from "msw/ws";
import * as v from "valibot";
import { PROXY_UNOWNED_HEADER, PROXY_URL_HEADER } from "./control";
import { JETSTREAM_SOCKETS } from "./jetstream-socket";
import {
  dohHandle,
  dohLexicon,
  isHandleLookup,
  isLoopback,
  isSandboxAddress,
  isSandboxHost,
  JETSTREAM_HOSTS,
  refuse,
  type Unowned
} from "./hosts";
import { inert } from "./inert";

/**
 * This process, pointed at a running sandbox: every request it makes to the sandbox's addresses goes to the sandbox's control API, and Jetstream connections to its local Jetstream, while everything else goes where it always did, or, with `unowned: "refuse"`, fails unless it's to this machine. What `@saeris/terrarium/register` and the Vite plugin do to the process they're in.
 *
 * Interception is Mock Service Worker's, and `node:dns`'s `resolveTxt` for handles' `_atproto` records, which resolvers such as `@atproto/identity`'s look up before they try HTTPS, and domains' `_lexicon` records. Once per process: a second call for the same sandbox, such as the Vite plugin's in a dev server `terrarium run` already preloaded, shares the first's, which stays in place until every caller has let go of it, and one for another sandbox throws. `"refuse"` wins: while any caller that asked for it holds on, what the sandbox doesn't own is refused for every caller.
 *
 * In a test's own process, for a sandbox in another, such as in a Vitest setup file:
 *
 *     import { intercept } from "@saeris/terrarium/intercept";
 *
 *     await intercept({ control: "http://127.0.0.1:2580", unowned: "refuse" });
 */

export interface InterceptOptions {
  /** The sandbox's control API, such as `http://127.0.0.1:2580`. */
  readonly control: string;
  /** What a request to an address the sandbox doesn't own does: reach the network (the default), or be refused with a 502, for the whole process, whatever its other callers asked for. */
  readonly unowned?: Unowned;
}

export interface Interception extends Disposable {
  /** Let go of the interception: once every caller has, the process's requests go where they were going again. What the end of a `using` scope does. */
  close(): void;
}

/** Where the process keeps which sandbox it's pointed at, its control API's address, while it is. */
const ACTIVE = Symbol.for("@saeris/terrarium/intercept");

/** The process's one interception, which every caller shares. */
interface Shared {
  /** Every caller that hasn't let go of it, and what it asked for. The last to let go ends the interception. */
  readonly holders: Set<{ readonly unowned: Unowned }>;
  /** What ends it, once it's in place. */
  readonly installed: Promise<() => void>;
}

/** Where the process keeps it, beside `ACTIVE`. Numbered, since a copy of another version's may be here too. */
const SHARED = Symbol.for("@saeris/terrarium/intercept/shared/1");

const everywhere: typeof globalThis & { [SHARED]?: Shared } = globalThis;

/** Made once for the process, as `./msw`'s is: a link per interception would leave another listener on Mock Service Worker's shared channel each time. */
const jetstream = ws.link(JETSTREAM_SOCKETS);

/** The part of an unhandled WebSocket frame that says where it was going. */
const socketFrameSchema = v.object({
  connection: v.object({ client: v.object({ url: v.instance(URL) }) })
});

/** How Jetstream's v2 stream refuses a request. */
const refusalSchema = v.object({ error: v.string(), message: v.string() });

/** The records in a DNS-over-HTTPS answer, each a quoted string. */
const dohAnswerSchema = v.object({
  Answer: v.optional(v.array(v.object({ data: v.string() })))
});

/** Whether `http.request` or `https.request` was asked, with options as the `ws` package asks, to open a WebSocket to one of Bluesky's Jetstream hosts. */
const isJetstreamUpgrade = (options: unknown): options is RequestOptions => {
  if (
    typeof options !== "object" ||
    options === null ||
    options instanceof URL
  ) {
    return false;
  }

  const { host, hostname, headers } = options as RequestOptions;

  return (
    JETSTREAM_HOSTS.has(String(hostname ?? host)) &&
    headers !== undefined &&
    !Array.isArray(headers) &&
    Object.entries(headers).some(
      ([name, value]) =>
        name.toLowerCase() === "upgrade" &&
        String(value).toLowerCase() === "websocket"
    )
  );
};

/** Why the sandbox's Jetstream refused a socket at `address`, in a close reason's 123 bytes: what it answers a plain `GET` there. Undefined when it didn't refuse it. */
const whyRefused = async (address: URL): Promise<string | undefined> => {
  const url = new URL(address);

  url.protocol = "http:";

  try {
    const { error, message } = v.parse(
      refusalSchema,
      await (await fetch(url)).json()
    );

    return `${error}: ${message}`.slice(0, 123);
  } catch {
    return undefined;
  }
};

/** The TLS session Mock Service Worker makes up for each connection it answers: what it ends with, alone or inside the wrapping Node gives the sessions it hands out. */
const MADE_UP_SESSION = Buffer.from("mocked session");

/** `tls.connect`'s arguments, without a session Mock Service Worker made up. `fetch` and `https`'s agents keep the session each connection to a host brings and offer it back on their next connection there, and OpenSSL can't read a made-up one: some Nodes leave its errors on the thread until that connection is answered, and any TLS connection in the thread that reads meanwhile, such as one the proxy for browsers decrypts, takes them as its own and fails. Without it, a connection is made exactly as it would be after OpenSSL had refused the session. */
const withoutMadeUpSession = (args: unknown[]): unknown[] =>
  args.map((arg) =>
    typeof arg === "object" &&
    arg !== null &&
    "session" in arg &&
    Buffer.isBuffer(arg.session) &&
    arg.session.subarray(-MADE_UP_SESSION.length).equals(MADE_UP_SESSION)
      ? { ...arg, session: undefined }
      : arg
  );

/** A TXT lookup that failed, as `node:dns` reports one, so a resolver takes it as no such record. */
const dnsError = (name: string, code: string, detail = ""): Error =>
  Object.assign(new Error(`queryTxt ${code} ${name}${detail}`), {
    code,
    syscall: "queryTxt",
    hostname: name
  });

/** Put the process's one interception in place, and give what ends it. `refusing` is asked of each request, since callers come and go. */
const install = async (
  control: string,
  sandbox: URL,
  refusing: () => boolean
): Promise<() => void> => {
  /** Anywhere but the sandbox and this machine. The sandbox may be on another machine on the LAN, so its own host isn't outside. */
  const outside = (url: URL): boolean =>
    !isSandboxAddress(url) &&
    !isLoopback(url.hostname) &&
    url.hostname !== sandbox.hostname;

  try {
    const healthy = await fetch(`${control}/health`).catch((error: unknown) => {
      throw new Error(
        `Terrarium found no sandbox at ${control} (${String(error)}). Start one with \`terrarium start\`, or set TERRARIUM_URL.`,
        { cause: error }
      );
    });
    // A sandbox that isn't listening, such as the one a reference PDS reaches through a private control API, has no Jetstream port to pipe to.
    const reported = v.parse(
      v.object({ local: v.optional(v.object({ jetstream: v.string() })) }),
      await healthy.json()
    ).local?.jetstream;
    // At the host this process reached the sandbox by: one it reports for itself may be an address only it can use, such as 0.0.0.0.
    const jetstreamUrl = reported === undefined ? undefined : new URL(reported);

    if (jetstreamUrl) {
      jetstreamUrl.hostname = sandbox.hostname;
    }

    const forward = async (request: Request): Promise<Response> => {
      const headers = new Headers(request.headers);

      headers.set(PROXY_URL_HEADER, request.url);

      const body =
        request.method === "GET" || request.method === "HEAD"
          ? undefined
          : await request.arrayBuffer();

      try {
        // To a local address no handler claims, so Mock Service Worker lets it through to the sandbox.
        return await fetch(`${control}/_proxy`, {
          method: request.method,
          headers,
          redirect: "manual",
          ...(body !== undefined && { body })
        });
      } catch (error) {
        const cause =
          error instanceof Error && error.cause instanceof Error
            ? error.cause
            : error;
        const why =
          cause instanceof Error
            ? `${"code" in cause ? `${String(cause.code)}: ` : ""}${cause.message}`
            : String(cause);

        // "fetch failed" alone says neither where nor why. As an XRPC error, a PDS making the request passes the message on.
        return Response.json(
          {
            error: "UpstreamFailure",
            message: `Terrarium couldn't reach the sandbox at ${control} for ${request.url} (${why}).`
          },
          { status: 502 }
        );
      }
    };

    const server = setupServer(
      http.all(
        ({ request }) => isSandboxAddress(new URL(request.url)),
        async ({ request }) => forward(request)
      ),
      // A handle lookup at a real domain is the sandbox's only if one of its accounts holds that handle, and a lexicon lookup only if one of them publishes that domain's lexicons, which only the sandbox knows: ask it, and send the lookup on where it was going when the answer is no.
      http.all(
        ({ request }) => {
          const url = new URL(request.url);

          return (
            (isHandleLookup(url) || dohLexicon(url) !== undefined) &&
            outside(url)
          );
        },
        async ({ request }) => {
          const answer = await forward(request);

          if (!answer.headers.has(PROXY_UNOWNED_HEADER)) {
            return answer;
          }

          return refusing()
            ? new Response(refuse(request.url), { status: 502 })
            : passthrough();
        }
      ),
      http.all(
        ({ request }) => refusing() && outside(new URL(request.url)),
        ({ request }) => new Response(refuse(request.url), { status: 502 })
      ),
      ...(jetstreamUrl
        ? [
            jetstream.addEventListener("connection", ({ client }) => {
              // The same path and query on the sandbox's own Jetstream port.
              const address = new URL(
                `${client.url.pathname}${client.url.search}`,
                jetstreamUrl
              );
              const upstream = new WebSocket(address);
              /** Whether it ended in an error, as one refused over HTTP does: Mock Service Worker has said it's open by then. */
              let errored = false;

              upstream.addEventListener("error", () => {
                errored = true;
              });
              upstream.addEventListener(
                "message",
                (event: { data: unknown }) => {
                  client.send(String(event.data));
                }
              );
              // With the code and reason Jetstream gave, such as v2 refusing a cursor.
              upstream.addEventListener(
                "close",
                ({ code, reason }: { code: number; reason: string }) => {
                  void (async (): Promise<void> => {
                    // The client's is open already, so it's told why as one in the sandbox's own process is.
                    const why = errored ? await whyRefused(address) : undefined;

                    if (why !== undefined) {
                      client.close(1008, why);
                    } else if (code === 1005 || code === 1006) {
                      client.close();
                    } else {
                      client.close(code, reason);
                    }
                  })();
                }
              );
              client.addEventListener("message", ({ data }) => {
                if (upstream.readyState === WebSocket.OPEN) {
                  upstream.send(data);
                } else {
                  upstream.addEventListener(
                    "open",
                    () => {
                      upstream.send(data);
                    },
                    { once: true }
                  );
                }
              });
              client.addEventListener("close", () => {
                upstream.close();
              });
            })
          ]
        : [])
    );

    server.listen({
      // Anything left over is let through, except, when refusing, a WebSocket leaving the machine: throwing here fails it.
      onUnhandledFrame: ({ frame }) => {
        if (!refusing() || frame.protocol !== "ws") {
          return;
        }

        const { url } = v.parse(socketFrameSchema, frame.data).connection
          .client;

        if (outside(url)) {
          throw new Error(refuse(url));
        }
      }
    });

    /** This machine's own TXT lookups, for what isn't the sandbox's. */
    const network = {
      promises: dns.promises.resolveTxt,
      callback: dns.resolveTxt
    };

    /** A TXT lookup through `node:dns`. A handle's `_atproto` record is the sandbox's to answer when one of its accounts holds the handle, as it is over DNS-over-HTTPS: otherwise a resolver that asks DNS first would find a real domain's own record, and a real account's DID, before the sandbox's answer over HTTPS. So is a domain's `_lexicon` record when one of its accounts publishes that domain's lexicons, which the reference PDS looks up only this way. Anything else goes to this machine's resolver, or, when refusing, nowhere. */
    const resolveTxt = async (name: string): Promise<string[][]> => {
      // Asked of the sandbox as the DNS-over-HTTPS lookup it already answers.
      const query = new URL("https://cloudflare-dns.com/dns-query");

      query.searchParams.set("name", name);
      query.searchParams.set("type", "TXT");

      const domain = dohHandle(query) ?? dohLexicon(query);

      if (domain !== undefined) {
        const answer = await forward(
          new Request(query, { headers: { accept: "application/dns-json" } })
        );

        if (!answer.headers.has(PROXY_UNOWNED_HEADER)) {
          if (!answer.ok) {
            throw dnsError(
              name,
              "ESERVFAIL",
              `: ${inert(await answer.text())}`
            );
          }

          const records =
            v.parse(dohAnswerSchema, await answer.json()).Answer ?? [];

          if (records.length === 0) {
            throw dnsError(name, "ENOTFOUND");
          }

          return records.map(({ data }) => [
            v.parse(v.string(), JSON.parse(data))
          ]);
        }

        // A .test or .internal domain the sandbox has no record for can't be anywhere else either.
        if (isSandboxHost(domain)) {
          throw dnsError(name, "ENOTFOUND");
        }
      }

      if (refusing()) {
        console.error(
          inert(
            `Terrarium refused a DNS lookup of ${name}, which it doesn't own.`
          )
        );

        throw dnsError(name, "EREFUSED");
      }

      return network.promises(name);
    };
    const resolveTxtCallback = callbackify(resolveTxt);

    // `dns.setServers` binds every lookup to the new servers again by assigning it: this one stays the sandbox's, and keeps the new binding for the rest.
    Object.defineProperty(dns.promises, "resolveTxt", {
      configurable: true,
      enumerable: true,
      get: () => resolveTxt,
      set(bound: typeof network.promises) {
        network.promises = bound;
      }
    });
    Object.defineProperty(dns, "resolveTxt", {
      configurable: true,
      enumerable: true,
      get: () => resolveTxtCallback,
      set(bound: typeof network.callback) {
        network.callback = bound;
      }
    });
    /** This process's own HTTP requests, for everything but a WebSocket to Jetstream. */
    const requests = { http: nodeHttp.request, https: nodeHttps.request };
    /** A WebSocket the `ws` package opens, as `@atproto/ws-client` does in Node and so `@bsky/jetstream` and others built on it, is an HTTP upgrade request, which Mock Service Worker can only answer as an ordinary request. One to Jetstream is sent to the sandbox's own Jetstream port instead, where the global `WebSocket`'s go. */
    const upgrading =
      (original: typeof nodeHttp.request): typeof nodeHttp.request =>
      (...args: unknown[]): ClientRequest => {
        const [options] = args;

        if (jetstreamUrl === undefined || !isJetstreamUpgrade(options)) {
          return Reflect.apply(original, undefined, args);
        }

        const { hostname, port } = jetstreamUrl;

        // `ws` gives its options alone, and listens for the answer itself.
        return requests.http({
          ...options,
          protocol: "http:",
          host: hostname,
          hostname,
          port,
          defaultPort: 80,
          agent: undefined,
          // Instead of the TLS connection `ws` makes for `wss:`.
          createConnection: () => net.connect(Number(port), hostname)
        });
      };

    for (const [target, original] of [
      [nodeHttp, requests.http],
      [nodeHttps, requests.https]
    ] as const) {
      Object.defineProperty(target, "request", {
        configurable: true,
        enumerable: true,
        writable: true,
        value: upgrading(original)
      });
    }

    /** This process's own TLS connections, which `fetch` and `https` make through `tls.connect`. */
    const connecting = tls.connect;

    Object.defineProperty(tls, "connect", {
      configurable: true,
      enumerable: true,
      writable: true,
      value: (...args: unknown[]): tls.TLSSocket =>
        Reflect.apply(connecting, tls, withoutMadeUpSession(args))
    });

    // So modules that imported them by name, as `@atproto/identity` does, get these too.
    syncBuiltinESMExports();

    return () => {
      server.close();

      for (const [target, value] of [
        [dns.promises, network.promises],
        [dns, network.callback]
      ] as const) {
        Object.defineProperty(target, "resolveTxt", {
          configurable: true,
          enumerable: true,
          writable: true,
          value
        });
      }

      for (const [target, value] of [
        [nodeHttp, requests.http],
        [nodeHttps, requests.https]
      ] as const) {
        Object.defineProperty(target, "request", {
          configurable: true,
          enumerable: true,
          writable: true,
          value
        });
      }

      Object.defineProperty(tls, "connect", {
        configurable: true,
        enumerable: true,
        writable: true,
        value: connecting
      });
      syncBuiltinESMExports();
      Reflect.deleteProperty(globalThis, ACTIVE);
      Reflect.deleteProperty(globalThis, SHARED);
    };
  } catch (error) {
    Reflect.deleteProperty(globalThis, ACTIVE);
    Reflect.deleteProperty(globalThis, SHARED);
    throw error;
  }
};

/** Point this process at the sandbox whose control API is at `control`, until it's closed. */
export const intercept = async ({
  control,
  unowned = "network"
}: InterceptOptions): Promise<Interception> => {
  const sandbox = new URL(control);
  const active: unknown = Reflect.get(globalThis, ACTIVE);

  // Its requests would go on reaching the first, unnoticed.
  if (typeof active === "string" && active !== sandbox.href) {
    throw new Error(
      `This process is already pointed at the sandbox at ${active}, so it can't be pointed at the one at ${sandbox.href}: close that interception first.`
    );
  }

  const holder = { unowned };
  let shared = everywhere[SHARED];

  if (shared) {
    shared.holders.add(holder);
  } else if (typeof active === "string") {
    // Put in place by a version of Terrarium that shares nothing, such as a `terrarium run` installed apart from the project's: it can't be made to refuse.
    if (unowned === "refuse") {
      throw new Error(
        "This process is already pointed at the sandbox by an older version of Terrarium, which can't be made to refuse what the sandbox doesn't own: use one version of Terrarium for both."
      );
    }

    return {
      close() {
        // That version's interception is its own to close.
      },
      [Symbol.dispose]() {
        // That version's interception is its own to close.
      }
    };
  } else {
    const holders: Shared["holders"] = new Set([holder]);

    Reflect.set(globalThis, ACTIVE, sandbox.href);
    shared = {
      holders,
      installed: install(control, sandbox, () =>
        [...holders].some((each) => each.unowned === "refuse")
      )
    };
    everywhere[SHARED] = shared;
  }

  const { holders, installed } = shared;
  // Another caller's may still be going in: until it's there, nothing is refused.
  const uninstall = await installed;

  const interception: Interception = {
    close() {
      // Once: again, it would undo whatever interception was made since.
      if (holders.delete(holder) && holders.size === 0) {
        uninstall();
      }
    },
    [Symbol.dispose]() {
      this.close();
    }
  };

  return interception;
};
