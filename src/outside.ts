import type { IncomingMessage, ServerResponse } from "node:http";
import { buffer } from "node:stream/consumers";
import { isSandboxHost, PROXY_UNOWNED_HEADER, PROXY_URL_HEADER } from "./hosts";

/**
 * A dev server's door for a browser outside the sandbox: any browser, at the address every dev server is opened at. The app's server code is inside the sandbox, so most of what an app does with the atmosphere never passes through the browser. What does is a redirect: signing in sends the browser to the account's own server, such as `https://alice.terrarium.test`, and that server sends it back to the app, at `https://myapp.internal`. Neither address exists outside the sandbox. So the dev server translates the first on its way out, to `http://alice.terrarium.test.localhost:5173`, a name every browser takes to be this machine, answers there itself with what the sandbox says, and translates the second, to its own address, on the way back.
 *
 * A browser on the sandbox's proxy (`terrarium browser`) asks for the app by its sandbox host and is left alone. What a page's own script asks of a sandbox address isn't translated: only where the browser is sent.
 */

/** One of the sandbox's hosts, as a browser outside it asks for it: under `.localhost`, at the dev server's own port. */
const FACE = /^(?<host>.+)\.localhost(?::\d+)?$/u;

/** What a hop of a connection says about itself, which the next hop says for itself. */
const HOP: ReadonlySet<string> = new Set([
  "connection",
  "content-encoding",
  "content-length",
  "expect",
  "host",
  "keep-alive",
  "transfer-encoding",
  "upgrade"
]);

/** Where a browser outside the sandbox finds `location`: the app at the dev server's own address, and any other of the sandbox's hosts under `.localhost` there. An address the network has is left as it is. */
export const outward = (
  location: string,
  app: string | undefined,
  port: number
): string => {
  if (!URL.canParse(location)) {
    return location;
  }

  const url = new URL(location);

  if (!isSandboxHost(url.hostname)) {
    return location;
  }

  const host = url.hostname === app ? "localhost" : `${url.hostname}.localhost`;

  return `http://${host}:${String(port)}${url.pathname}${url.search}${url.hash}`;
};

/** Translate the `Location` a response of the dev server's own leaves with. A framework may set it with `setHeader` or hand it to `writeHead`, as `@cloudflare/vite-plugin` hands a Worker's, so that is where it's read. */
const relocate = (
  response: ServerResponse,
  translate: (location: string) => string
): void => {
  const send = response.writeHead.bind(response);

  Object.defineProperty(response, "writeHead", {
    value: (...args: unknown[]): unknown => {
      const set = response.getHeader("location");

      if (typeof set === "string") {
        response.setHeader("location", translate(set));
      }

      for (const arg of args) {
        if (typeof arg === "object" && arg !== null) {
          for (const [name, value] of Object.entries(arg)) {
            if (
              name.toLowerCase() === "location" &&
              typeof value === "string"
            ) {
              Reflect.set(arg, name, translate(value));
            }
          }
        }
      }

      return Reflect.apply(send, undefined, args);
    }
  });
};

/** Answer a browser's request for `host`, one of the sandbox's, with what the sandbox says there: an account's sign-in page, and the redirect back to the app that follows it. */
const face = async (
  control: string,
  host: string,
  request: IncomingMessage,
  response: ServerResponse,
  translate: (location: string) => string
): Promise<void> => {
  const { method = "GET", url = "/" } = request;
  const headers = new Headers();

  for (const [name, value] of Object.entries(request.headers)) {
    if (!HOP.has(name) && value !== undefined) {
      headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    }
  }

  // The page is the host's own, whatever name the browser reached it by.
  if (headers.has("origin")) {
    headers.set("origin", `https://${host}`);
  }

  headers.delete("referer");
  headers.set(PROXY_URL_HEADER, `https://${host}${url}`);

  try {
    const answer = await fetch(`${control}/_proxy`, {
      method,
      headers,
      redirect: "manual",
      ...(method !== "GET" &&
        method !== "HEAD" && { body: new Uint8Array(await buffer(request)) })
    });

    if (answer.headers.has(PROXY_UNOWNED_HEADER)) {
      response
        .writeHead(404, { "content-type": "text/plain" })
        .end(`The sandbox has no ${host}.`);

      return;
    }

    for (const [name, value] of answer.headers) {
      if (!HOP.has(name) && name !== "set-cookie") {
        response.setHeader(
          name,
          name === "location" ? translate(value) : value
        );
      }
    }

    response.setHeader("set-cookie", answer.headers.getSetCookie());
    response
      .writeHead(answer.status)
      .end(new Uint8Array(await answer.arrayBuffer()));
  } catch (error) {
    response
      .writeHead(502, { "content-type": "text/plain" })
      .end(
        `The sandbox did not answer for ${host}: ${error instanceof Error ? error.message : String(error)}`
      );
  }
};

export interface DoorOptions {
  /** The sandbox's control API. */
  readonly control: string;
  /** The host the dev server has inside the sandbox, if it has one. */
  readonly app: string | undefined;
  /** The port the dev server listens on, once it does. */
  readonly port: () => number | undefined;
}

/** The door, as a middleware of the dev server's, before any of its own. */
export const door =
  ({ control, app, port }: DoorOptions) =>
  (
    request: IncomingMessage,
    response: ServerResponse,
    next: () => void
  ): void => {
    const listening = port();
    const { host: asked = "" } = request.headers;

    // Asked for by its sandbox host: a browser on the sandbox's proxy, or a PDS, to which the sandbox's addresses are real.
    if (listening === undefined || asked.replace(/:\d+$/u, "") === app) {
      next();

      return;
    }

    const translate = (location: string): string =>
      outward(location, app, listening);
    const host = FACE.exec(asked)?.groups?.["host"];

    if (host === undefined || !isSandboxHost(host)) {
      relocate(response, translate);
      next();

      return;
    }

    void face(control, host, request, response, translate);
  };
