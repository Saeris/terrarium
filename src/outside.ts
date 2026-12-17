import { createHash } from "node:crypto";
import {
  request as forward,
  type IncomingMessage,
  type ServerResponse
} from "node:http";
import { buffer } from "node:stream/consumers";
import {
  isSandboxHost,
  PROXY_UNOWNED_HEADER,
  PROXY_URL_HEADER,
  SANDBOX_TLDS
} from "./hosts";

/**
 * A dev server's door for a browser outside the sandbox: any browser, at the address every dev server is opened at. The app's server code is inside the sandbox, so most of what an app does with the atmosphere never passes through the browser. What does is where the browser is sent: signing in sends it to the account's own server, such as `https://alice.terrarium.test`, and that server sends it back to the app, at `https://myapp.internal`. Neither address exists outside the sandbox. So the dev server translates the first on its way out, to `http://alice.terrarium.test.localhost:5173`, a name every browser takes to be this machine, answers there itself with what the sandbox says, and translates the second, to its own address, on the way back. A redirect is translated as it leaves; a page that sends the browser on from its own script is given a script of the door's that has it go to the translated address instead.
 *
 * A browser on the sandbox's proxy (`terrarium browser`) asks for the app by its sandbox host and is left alone. What a page's own script asks of a sandbox address, with `fetch`, isn't translated: only where the browser is sent.
 */

/** One of the sandbox's hosts, as a browser outside it asks for it: under `.localhost`, at the dev server's own port. */
const FACE = /^(?<host>.+)\.localhost(?::\d+)?$/u;

/** What a hop of a connection says about itself, which the next hop says for itself. The browser's `Accept-Encoding` is one: asked without it, the sandbox answers with a page as it is, which the door can give its script. */
const HOP: ReadonlySet<string> = new Set([
  "accept-encoding",
  "connection",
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

/**
 * The page's half of the door. A page's own script can send the browser to one of the sandbox's hosts as well as a redirect can: an app may hand its page the account's authorize URL rather than redirect it there, as `@svelte-atproto/oauth` does, and the reference PDS's page goes on to its own address that way once it's given consent. So each page the door passes is given this, which turns such a navigation into one to where `outward` would have translated it. It listens for the Navigation API's `navigate` event, which Chrome and Edge have from 102, Firefox from 147 and Safari from 26.2: in a browser without it, it does nothing. A form posted to a sandbox host goes where it was going, since going elsewhere would drop what it posts.
 */
const steeringScript = (app: string | undefined, port: number): string =>
  `(() => {
  const tlds = ${JSON.stringify(SANDBOX_TLDS)}, app = ${JSON.stringify(app ?? null)}, port = ${String(port)};
  globalThis.navigation?.addEventListener("navigate", (event) => {
    const { hostname, pathname, search, hash } = new URL(event.destination.url);
    if (!event.cancelable || event.formData || !tlds.some((tld) => hostname === tld || hostname.endsWith("." + tld))) return;
    event.preventDefault();
    location[event.navigationType === "replace" ? "replace" : "assign"]("http://" + (hostname === app ? "localhost" : hostname + ".localhost") + ":" + port + pathname + search + hash);
  });
})();`;

/** The page's half of the door as it goes into a page, and the hash a Content-Security-Policy lets it run by. */
interface Steering {
  readonly tag: Buffer;
  readonly source: string;
}

const steer = (app: string | undefined, port: number): Steering => {
  const script = steeringScript(app, port);

  return {
    tag: Buffer.from(`<script>${script}</script>`),
    source: `'sha256-${createHash("sha256").update(script).digest("base64")}'`
  };
};

/** Whether a response is an HTML page, by its `Content-Type`. */
const isHtml = (type: unknown): boolean =>
  typeof type === "string" &&
  type.split(";")[0]?.trim().toLowerCase() === "text/html";

/** Where the script goes in a page: before the end of its head, where Vite puts its own client, so it listens before the page's own scripts run. */
const HEAD_END = /<\/head\s*>/iu;

/** A part of a page with the script put in before the end of its head, if the end of its head is in it. */
const insert = (chunk: Buffer, tag: Buffer): Buffer | undefined => {
  // Read a byte to a character, so where it's found is where it is in the bytes.
  const at = chunk.toString("latin1").search(HEAD_END);

  return at === -1
    ? undefined
    : Buffer.concat([chunk.subarray(0, at), tag, chunk.subarray(at)]);
};

/** Sources that turn `'unsafe-inline'` off where they're beside it. */
const INLINE_OFF = /^'(?:nonce-|sha(?:256|384|512)-|strict-dynamic')/iu;

/** One Content-Security-Policy, letting the script run too. The directive inline scripts answer to, the first of `script-src-elem`, `script-src` and `default-src` it has, is given the script's hash, unless it lets any inline script run already; for `default-src`, a `script-src` is added instead, so nothing but the script is let in. A policy without any of them is left as it is. */
const permitOne = (policy: string, source: string): string => {
  const directives = policy
    .split(";")
    .map((directive) => directive.trim().split(/\s+/u))
    .filter((directive) => directive.join("") !== "");
  const governing = ["script-src-elem", "script-src", "default-src"]
    .map((name) => directives.find(([named]) => named?.toLowerCase() === name))
    .find((directive) => directive !== undefined);

  if (governing === undefined) {
    return policy;
  }

  const [name = "", ...sources] = governing;
  const lowered = sources.map((value) => value.toLowerCase());

  if (
    lowered.includes("'unsafe-inline'") &&
    !lowered.some((value) => INLINE_OFF.test(value))
  ) {
    return policy;
  }

  const allowed = [
    ...sources.filter((value) => value.toLowerCase() !== "'none'"),
    source
  ];

  return (
    name.toLowerCase() === "default-src"
      ? [...directives, ["script-src", ...allowed]]
      : directives.map((directive) =>
          directive === governing ? [name, ...allowed] : directive
        )
  )
    .map((directive) => directive.join(" "))
    .join("; ");
};

/** A `Content-Security-Policy` header, letting the script run too: each of its policies is enforced on its own, so each is changed. */
const permit = (header: string, source: string): string =>
  header
    .split(",")
    .map((policy) => permitOne(policy, source))
    .join(",");

/** The bytes of a chunk a response is written with, as `write` and `end` take it. */
const bytes = (chunk: unknown, encoding: unknown): Buffer | undefined =>
  typeof chunk === "string"
    ? Buffer.from(
        chunk,
        typeof encoding === "string" && Buffer.isEncoding(encoding)
          ? encoding
          : "utf8"
      )
    : chunk instanceof Uint8Array
      ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
      : undefined;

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
    },
    // As a method of the response's own would be, so whatever comes after can wrap it in turn.
    writable: true,
    configurable: true
  });
};

/** Give an HTML page of the dev server's own the page's half of the door. Its headers may be set with `setHeader` or handed to `writeHead`, as they are for `Location`. A page may be sent in parts as it's made, so the script goes into the part that ends its head, or at the end of the page if no part does by itself; its `Content-Length` and `Content-Security-Policy`, if it has them, are made to fit. A page sent compressed is left as it is, as is anything that isn't a page. */
const steerPages = (response: ServerResponse, steering: Steering): void => {
  const send = response.writeHead.bind(response);
  const write = response.write.bind(response);
  const end = response.end.bind(response);
  /** Whether the page is still to be given the script: known once its headers are. */
  let pending: boolean | undefined;

  /** A header as the response will leave with it: handed to `writeHead`, which wins, or set before. */
  const header = (
    given: readonly object[],
    name: string
  ): { value: unknown; set: (value: string | string[]) => void } => {
    for (const headers of given.toReversed()) {
      const key = Object.keys(headers).find(
        (each) => each.toLowerCase() === name
      );

      if (key !== undefined) {
        return {
          value: Reflect.get(headers, key),
          set: (value) => Reflect.set(headers, key, value)
        };
      }
    }

    return {
      value: response.getHeader(name),
      set: (value) => response.setHeader(name, value)
    };
  };

  const decide = (given: readonly object[]): void => {
    const encoding = header(given, "content-encoding").value;

    pending =
      isHtml(header(given, "content-type").value) &&
      (encoding === undefined ||
        (typeof encoding === "string" &&
          encoding.toLowerCase() === "identity"));

    if (!pending) {
      return;
    }

    const length = header(given, "content-length");
    const policy = header(given, "content-security-policy");

    if (length.value !== undefined) {
      length.set(String(Number(length.value) + steering.tag.length));
    }

    if (Array.isArray(policy.value)) {
      policy.set(
        policy.value.map((each) => permit(String(each), steering.source))
      );
    } else if (typeof policy.value === "string") {
      policy.set(permit(policy.value, steering.source));
    }
  };

  /** Decided from what's been set, when the page is written to before its head is sent. */
  const undecided = (): void => {
    if (pending === undefined && !response.headersSent) {
      decide([]);
    }
  };

  Object.defineProperty(response, "writeHead", {
    value: (...args: unknown[]): unknown => {
      if (pending === undefined) {
        decide(
          args.filter(
            (arg): arg is object =>
              typeof arg === "object" && arg !== null && !Array.isArray(arg)
          )
        );
      }

      return Reflect.apply(send, undefined, args);
    },
    writable: true,
    configurable: true
  });

  Object.defineProperty(response, "write", {
    value: (chunk: unknown, ...rest: unknown[]): unknown => {
      undecided();

      const written = pending === true ? bytes(chunk, rest[0]) : undefined;
      const steered =
        written === undefined ? undefined : insert(written, steering.tag);

      if (steered === undefined) {
        return Reflect.apply(write, undefined, [chunk, ...rest]);
      }

      pending = false;

      return Reflect.apply(write, undefined, [
        steered,
        ...rest.filter((arg) => typeof arg === "function")
      ]);
    },
    writable: true,
    configurable: true
  });

  Object.defineProperty(response, "end", {
    value: (...args: unknown[]): unknown => {
      undecided();

      if (pending !== true) {
        return Reflect.apply(end, undefined, args);
      }

      pending = false;

      const [chunk, ...rest] =
        typeof args[0] === "function" ? [undefined, ...args] : args;
      const written = bytes(chunk, rest[0]) ?? Buffer.alloc(0);

      return Reflect.apply(end, undefined, [
        insert(written, steering.tag) ?? Buffer.concat([written, steering.tag]),
        ...rest.filter((arg) => typeof arg === "function")
      ]);
    },
    writable: true,
    configurable: true
  });
};

/** Answer a browser's request for `host`, one of the sandbox's, with what the sandbox says there: an account's sign-in page, and the redirect back to the app that follows it. */
const face = async (
  control: string,
  host: string,
  request: IncomingMessage,
  response: ServerResponse,
  translate: (location: string) => string,
  steering: Steering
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

  const referer = headers.get("referer");

  headers.delete("referer");

  // And so is the page it came from, when that's one of the host's: the reference PDS takes a sign-in only from its own page.
  if (referer !== null && URL.canParse(referer)) {
    const from = new URL(referer);

    if (from.host === request.headers.host) {
      headers.set("referer", `https://${host}${from.pathname}${from.search}`);
    }
  }

  headers.set(PROXY_URL_HEADER, `https://${host}${url}`);

  try {
    const body =
      method === "GET" || method === "HEAD" ? undefined : await buffer(request);
    // Over `node:http`, not `fetch`, which says `Sec-Fetch-Mode: cors` of every request it makes: the reference PDS shows its sign-in page only to a navigation, as the browser said this was.
    const answer = await new Promise<IncomingMessage>((resolve, reject) => {
      forward(
        `${control}/_proxy`,
        {
          method,
          headers: {
            ...Object.fromEntries(headers),
            ...(body !== undefined && { "content-length": String(body.length) })
          }
        },
        resolve
      )
        .on("error", reject)
        .end(body);
    });
    const said = await buffer(answer);

    if (answer.headers[PROXY_UNOWNED_HEADER] !== undefined) {
      response
        .writeHead(404, { "content-type": "text/plain" })
        .end(`The sandbox has no ${host}.`);

      return;
    }

    // A page of the host's, such as the reference PDS's sign-in page, may send the browser on from its own script too.
    const page =
      method !== "HEAD" &&
      isHtml(answer.headers["content-type"]) &&
      answer.headers["content-encoding"] === undefined;

    for (const [name, value] of Object.entries(answer.headers)) {
      if (!HOP.has(name) && value !== undefined) {
        response.setHeader(
          name,
          name === "location" && typeof value === "string"
            ? translate(value)
            : page && name === "content-security-policy"
              ? permit(String(value), steering.source)
              : value
        );
      }
    }

    response
      .writeHead(answer.statusCode ?? 502)
      .end(
        page
          ? (insert(said, steering.tag) ?? Buffer.concat([said, steering.tag]))
          : said
      );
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
    const steering = steer(app, listening);
    const host = FACE.exec(asked)?.groups?.["host"];

    if (host === undefined || !isSandboxHost(host)) {
      relocate(response, translate);

      // A `HEAD` has no page to give the script, and its `Content-Length` is left as the page's own.
      if (request.method !== "HEAD") {
        steerPages(response, steering);
      }

      next();

      return;
    }

    void face(control, host, request, response, translate, steering);
  };
