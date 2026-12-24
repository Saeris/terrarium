import { readFile } from "node:fs/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable, type Duplex } from "node:stream";
import * as v from "valibot";
import { replaceFile } from "./files";
import { isSandboxHost } from "./hosts";
import type { Terrarium } from "./terrarium";

/**
 * Apps running somewhere else on the LAN, such as a hackathon team's dev server on their own laptop, put inside the sandbox at a `.internal` host: every PDS reaches the app there, for its OAuth client metadata, its did:web document as a space's managing app, or a syncer's webhooks, and so does a browser using the sandbox's proxy. Each request is sent on to the app's own address with the Host it was addressed to, as a reverse proxy sends it, and `x-forwarded-host` and `x-forwarded-proto` saying the same.
 */

export interface App {
  /** Where the sandbox puts it, such as `myapp.internal`. */
  readonly host: string;
  /** Where it really runs, such as `http://192.168.1.20:5173`. */
  readonly url: string;
}

export interface Apps {
  list(): readonly App[];
  /** Put an app in, or move it: `{ host, url }`, checked. */
  add(app: unknown): Promise<App>;
  remove(host: string): Promise<boolean>;
  /** Carry a WebSocket a browser opened to an app's sandbox host, `url`, through to where the app runs, as a dev server's hot reloading needs. False when there's no app there. */
  upgrade(
    url: URL,
    incoming: IncomingMessage,
    socket: Duplex,
    head: Buffer
  ): boolean;
}

const appSchema = v.object({
  host: v.pipe(
    v.string(),
    v.toLowerCase(),
    v.check(
      isSandboxHost,
      "An app goes at a .internal host (or .test), which can't exist outside the sandbox."
    )
  ),
  url: v.pipe(
    v.string(),
    v.url(),
    v.check(
      (url) => ["http:", "https:"].includes(new URL(url).protocol),
      "An app's address is http:// or https://."
    ),
    v.transform((url) => new URL(url).origin)
  )
});

export const parseApp = (input: unknown): App => v.parse(appSchema, input);

/** Headers that describe one hop, not the request. */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "upgrade"
]);

/**
 * Send a request addressed to the app's sandbox host on to where it runs, as it was made. Not with `fetch`, which says every request it sends is a `cors` one: a navigation the app's dev server would let through, such as an OAuth callback, would arrive as a cross-site request it refuses.
 */
export const forwardTo =
  (origin: string) =>
  async (request: Request): Promise<Response> => {
    const url = new URL(request.url);

    const headers: Record<string, string> = {};

    for (const [name, value] of request.headers) {
      if (!HOP_BY_HOP.has(name)) {
        headers[name] = value;
      }
    }

    // Addressed as it was asked for, as a reverse proxy passes it on: a framework builds the request's URL from Host, and checks a request's Origin against it.
    headers["host"] = url.host;
    headers["x-forwarded-host"] = url.host;
    headers["x-forwarded-proto"] = url.protocol.replace(/:$/u, "");
    // Asked for uncompressed, as a `fetch` would hand it on: whatever reads it next reads it as it is.
    headers["accept-encoding"] = "identity";

    const body =
      request.method === "GET" || request.method === "HEAD"
        ? undefined
        : Buffer.from(await request.arrayBuffer());
    // Joined, not resolved: a path may start with two slashes, which resolving would take for another address.
    const to = new URL(`${origin}${url.pathname}${url.search}`);

    return new Promise((resolve) => {
      const asking = (to.protocol === "https:" ? httpsRequest : httpRequest)(
        to,
        {
          method: request.method,
          headers: {
            ...headers,
            ...(body !== undefined && { "content-length": String(body.length) })
          }
        },
        (incoming) => {
          const answer = new Headers();

          for (const [name, value] of Object.entries(incoming.headers)) {
            if (HOP_BY_HOP.has(name)) {
              continue;
            }

            for (const each of [value ?? []].flat()) {
              answer.append(name, each);
            }
          }

          const status = incoming.statusCode ?? 502;

          // Which no `Response` can have.
          if (status < 200 || status > 599) {
            incoming.resume();
            resolve(
              new Response(
                `${url.host} is at ${origin}, which answered with ${String(status)}, not an HTTP status.`,
                { status: 502 }
              )
            );

            return;
          }

          const empty =
            [204, 205, 304].includes(status) || request.method === "HEAD";

          if (empty) {
            incoming.resume();
          }

          resolve(
            new Response(
              empty ? null : (Readable.toWeb(incoming) as ReadableStream),
              {
                status,
                statusText: incoming.statusMessage ?? "",
                headers: answer
              }
            )
          );
        }
      );

      asking.on("error", (error) => {
        resolve(
          new Response(
            `${url.host} is at ${origin}, which didn't answer (${String(error)}).`,
            { status: 502 }
          )
        );
      });
      asking.end(body);
    });
  };

/** The app's answer to an upgrade, as it's written on the browser's socket. */
const switching = ({ statusMessage, rawHeaders }: IncomingMessage): string => {
  const lines = [`HTTP/1.1 101 ${statusMessage ?? ""}`];

  for (let at = 0; at < rawHeaders.length; at += 2) {
    lines.push(`${rawHeaders[at] ?? ""}: ${rawHeaders[at + 1] ?? ""}`);
  }

  return `${lines.join("\r\n")}\r\n\r\n`;
};

/** Carry a WebSocket opened to the app's sandbox host through to where it runs: the upgrade is asked of the app as it was asked of the sandbox, and once the app takes it, the two sockets are joined. */
const upgradeTo = (
  origin: string,
  url: URL,
  incoming: IncomingMessage,
  socket: Duplex,
  early: Buffer
): void => {
  const to = new URL(`${origin}${url.pathname}${url.search}`);
  const asking = (to.protocol === "https:" ? httpsRequest : httpRequest)(to, {
    method: incoming.method,
    headers: {
      ...incoming.headers,
      host: url.host,
      "x-forwarded-host": url.host,
      "x-forwarded-proto": "https"
    }
  });

  socket.on("error", () => {
    asking.destroy();
  });
  asking.on("upgrade", (answer, app, appEarly) => {
    socket.write(switching(answer));
    app.write(early);
    socket.write(appEarly);
    app.pipe(socket).pipe(app);
    app.on("error", () => {
      socket.destroy();
    });
  });
  // Turned down: the browser hears so, as it would from the app itself.
  asking.on("response", (answer) => {
    answer.resume();
    socket.end(
      `HTTP/1.1 ${String(answer.statusCode ?? 502)} ${answer.statusMessage ?? ""}\r\nconnection: close\r\n\r\n`
    );
  });
  asking.on("error", () => {
    socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
  });
  asking.end();
};

export const createApps = async (
  terrarium: Terrarium,
  { file }: { readonly file?: string | undefined } = {}
): Promise<Apps> => {
  const mounted = new Map<string, { app: App; unmount: () => void }>();

  const save = async (): Promise<void> => {
    if (file === undefined) {
      return;
    }

    await replaceFile(file, () =>
      JSON.stringify(
        [...mounted.values()].map(({ app }) => app),
        null,
        2
      )
    );
  };

  const put = (app: App): void => {
    mounted.get(app.host)?.unmount();
    mounted.set(app.host, {
      app,
      unmount: terrarium.mount(app.host, forwardTo(app.url))
    });
  };

  if (file !== undefined) {
    const saved = await readFile(file, "utf8").catch(() => undefined);

    for (const app of saved === undefined
      ? []
      : v.parse(v.array(appSchema), JSON.parse(saved))) {
      put(app);
    }
  }

  return {
    list: () => [...mounted.values()].map(({ app }) => app),
    async add(input) {
      const app = parseApp(input);

      put(app);
      await save();

      return app;
    },
    async remove(host) {
      const found = mounted.get(host.toLowerCase());

      if (!found) {
        return false;
      }

      found.unmount();
      mounted.delete(found.app.host);
      await save();

      return true;
    },
    upgrade(url, incoming, socket, early) {
      const found = mounted.get(url.hostname);

      if (!found) {
        return false;
      }

      upgradeTo(found.app.url, url, incoming, socket, early);

      return true;
    }
  };
};
