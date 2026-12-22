import { createHash } from "node:crypto";
import type { EventEmitter } from "node:events";
import {
  createServer,
  request as forward,
  type IncomingMessage,
  type ServerResponse
} from "node:http";
import type { Duplex } from "node:stream";
import { buffer } from "node:stream/consumers";
import { actsHere, isOwnPage } from "./acts-here";
import {
  isSandboxHost,
  PROXY_UNOWNED_HEADER,
  PROXY_URL_HEADER,
  SANDBOX_TLDS
} from "./hosts";
import { once } from "./lifetime";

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

/**
 * One way a browser outside the sandbox reaches the dev server, and the sandbox's other hosts through it: the address the app has that way, and the address each other host has. The door's own is at `.localhost`, which reaches only this machine; another device needs another, such as a tunnel for each host, whose addresses are whatever the tunnels are given. A request that comes in at one of them (`entrance`) is answered, and translated, with the same set's addresses, so a browser that came in at one stays among them. Each is an origin, such as `https://quiet-river.trycloudflare.com`.
 */
export interface Faces {
  /** The app's address. */
  readonly app: string;
  /** The address `host`, another of the sandbox's hosts, has, if it has one yet that a browser can be sent to: never one still being set up. */
  origin(host: string): string | undefined;
  /** Give `host` an address, such as by opening a tunnel to it, if it can have one: there only once a browser sent to it would arrive, however long that takes, which may be minutes. */
  open(host: string): Promise<string | undefined>;
  /** Take back the address `host` has, if it has one, or stop giving it one that's still being set up. */
  close(host: string): Promise<void>;
  /** The other host of the sandbox's whose address `authority` is, if it's one of these: for knowing where a URL leads, never for whom a request is, which its `Host` can't be trusted to say. */
  host(authority: string): string | undefined;
}

/** The door's own faces: the app at the dev server's own address, and any other of the sandbox's hosts under `.localhost` there. Every host has an address already, so none is ever opened. */
const local = (port: number): Omit<Faces, "open" | "close"> => ({
  app: `http://localhost:${String(port)}`,
  origin: (host) => `http://${host}.localhost:${String(port)}`,
  host: (authority) => FACE.exec(authority)?.groups?.["host"]
});

/** The path, at any of a set's addresses but the door's own, that sends the browser on to the address one of the sandbox's hosts has in that set: where a page's script goes, since it can't know the address, and where a redirect to a host with no address yet goes, while it's given one. Under `/@`, as Vite's own paths are (`/@vite/client`, `/@fs/`), which an app's routes keep clear of. */
const GO = "/@terrarium/go";

/** The names a dev server is reached by on this machine, any of which it may build its own URLs from. */
const OWN_NAMES: ReadonlySet<string> = new Set([
  "localhost",
  "127.0.0.1",
  "[::1]"
]);

/** What there is to say of an address that's still being set up, when whoever asked for it has waited as long as a request should. */
export const LATER = Symbol("later");

/** How long the page that waits for an address does before it asks again, in seconds. */
const ASKS_AGAIN = 3;

/** What a location is for: the app, which every set has an address for, or another of the sandbox's hosts, which may have none yet, at `sandbox`, the location's address in the sandbox. */
type Destination =
  | { readonly host: undefined }
  | { readonly host: string; readonly sandbox: string };

/** What `url` is for, if it's one of the sandbox's addresses or, given the dev server's `port`, one of this machine's for it: the app at its own address, or another of the sandbox's hosts at its `.localhost` name there. */
const destinationOf = (
  url: URL,
  app: string | undefined,
  port: number | undefined
): Destination | undefined => {
  if (isSandboxHost(url.hostname)) {
    return url.hostname === app
      ? { host: undefined }
      : { host: url.hostname, sandbox: url.href };
  }

  if (
    port === undefined ||
    url.protocol !== "http:" ||
    url.port !== String(port)
  ) {
    return undefined;
  }

  if (OWN_NAMES.has(url.hostname)) {
    return { host: undefined };
  }

  const host = FACE.exec(url.host)?.groups?.["host"];

  return host === undefined || !isSandboxHost(host)
    ? undefined
    : host === app
      ? { host: undefined }
      : {
          host,
          sandbox: `https://${host}${url.pathname}${url.search}${url.hash}`
        };
};

/** Where a browser reaching the dev server at `faces` finds `location`: the app at its address there, and any other of the sandbox's hosts at the address it has there, or by way of `GO` while it has none. An address the network has is left as it is. A set other than the door's own is given the dev server's `port`, so this machine's own addresses for them are translated too: a request at the set's address reaches the app as one made at `http://localhost:<port>`, so a framework that makes a redirect whole from the request's URL names that, where a browser on another device would go to its own machine. */
const translator =
  (
    faces: Pick<Faces, "app" | "origin">,
    app: string | undefined,
    port?: number
  ) =>
  (location: string): string => {
    if (!URL.canParse(location)) {
      return location;
    }

    const url = new URL(location);
    const rest = `${url.pathname}${url.search}${url.hash}`;
    const to = destinationOf(url, app, port);

    if (to === undefined) {
      return location;
    }

    if (to.host === undefined) {
      return `${faces.app}${rest}`;
    }

    const origin = faces.origin(to.host);

    return origin === undefined
      ? `${GO}?to=${encodeURIComponent(to.sandbox)}`
      : `${origin}${rest}`;
  };

/** Where a browser outside the sandbox finds `location`: the app at the dev server's own address, and any other of the sandbox's hosts under `.localhost` there. An address the network has is left as it is. */
export const outward = (
  location: string,
  app: string | undefined,
  port: number
): string => translator(local(port), app)(location);

/**
 * The page's half of the door. A page's own script can send the browser to one of the sandbox's hosts as well as a redirect can: an app may hand its page the account's authorize URL rather than redirect it there, as `@svelte-atproto/oauth` does, and the reference PDS's page goes on to its own address that way once it's given consent. So each page the door passes is given this, which turns such a navigation into one to `destination`, an expression of what it was going to. It listens for the Navigation API's `navigate` event, which Chrome and Edge have from 102, Firefox from 147 and Safari from 26.2: in a browser without it, it does nothing. A form posted to a sandbox host goes where it was going, since going elsewhere would drop what it posts.
 */
const steeringScript = (constants: string, destination: string): string =>
  `(() => {
  const tlds = ${JSON.stringify(SANDBOX_TLDS)}${constants};
  globalThis.navigation?.addEventListener("navigate", (event) => {
    const { hostname, pathname, search, hash } = new URL(event.destination.url);
    if (!event.cancelable || event.formData || !tlds.some((tld) => hostname === tld || hostname.endsWith("." + tld))) return;
    event.preventDefault();
    location[event.navigationType === "replace" ? "replace" : "assign"](${destination});
  });
})();`;

/** The page's half of the door as it goes into a page, and the hash a Content-Security-Policy lets it run by. */
interface Steering {
  readonly tag: Buffer;
  readonly source: string;
}

const steer = (script: string): Steering => ({
  tag: Buffer.from(`<script>${script}</script>`),
  source: `'sha256-${createHash("sha256").update(script).digest("base64")}'`
});

/** The script at the door's own faces, which has the page go where `outward` would have translated a redirect, worked out in the page. */
const steerLocally = (app: string | undefined, port: number): Steering =>
  steer(
    steeringScript(
      `, app = ${JSON.stringify(app ?? null)}, port = ${String(port)}`,
      `"http://" + (hostname === app ? "localhost" : hostname + ".localhost") + ":" + port + pathname + search + hash`
    )
  );

/** The script at any other set's faces, whose addresses can't be worked out in the page and may not exist yet: it has the page go by way of `GO` at the address it's at. The same in every set, so its hash is too. */
const STEER_BY_GO = steer(
  steeringScript(
    "",
    `${JSON.stringify(`${GO}?to=`)} + encodeURIComponent(event.destination.url)`
  )
);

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

/** Ask the sandbox at `control` for `url`, one of its own addresses. Over `node:http`, not `fetch`, which says `Sec-Fetch-Mode: cors` of every request it makes: the reference PDS shows its sign-in page only to a navigation, as the browser said this was. */
const ask = async (
  control: string,
  url: string,
  method = "GET",
  headers: Record<string, string> = {},
  body?: Buffer
): Promise<IncomingMessage> =>
  new Promise((resolve, reject) => {
    forward(
      `${control}/_proxy`,
      {
        method,
        headers: {
          ...headers,
          [PROXY_URL_HEADER]: url,
          ...(body !== undefined && { "content-length": String(body.length) })
        }
      },
      resolve
    )
      .on("error", reject)
      .end(body);
  });

/** Whether `host` is one of the sandbox's servers, such as a PDS or an app, rather than only a name it answers for. An account's handle is a name of the last kind: only other servers ask after it, to learn whose it is, and signing in goes to its PDS's own host. */
const isServed = async (control: string, host: string): Promise<boolean> => {
  const answer = await new Promise<IncomingMessage>((resolve, reject) => {
    forward(`${control}/hosts`, resolve).on("error", reject).end();
  });
  const hosts: unknown = JSON.parse(String(await buffer(answer)));

  return Array.isArray(hosts) && hosts.includes(host);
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

  try {
    const body =
      method === "GET" || method === "HEAD" ? undefined : await buffer(request);
    const answer = await ask(
      control,
      `https://${host}${url}`,
      method,
      Object.fromEntries(headers),
      body
    );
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
    if (response.headersSent) {
      response.destroy();

      return;
    }

    response
      .writeHead(502, { "content-type": "text/plain" })
      .end(
        `The sandbox did not answer for ${host}: ${error instanceof Error ? error.message : String(error)}`
      );
  }
};

/** Whether `authority` is one of `faces`' addresses, for the app or for one of the sandbox's own hosts. */
const isAmong = (faces: Faces, authority: string): boolean =>
  authority === new URL(faces.app).host || faces.host(authority) !== undefined;

/** Where a request from outside arrived: at one of a set's addresses, for the app or for another of the sandbox's hosts. All of it is known from the entrance it came in by, and none from the request. */
export interface Arrival {
  readonly faces: Faces;
  /** The other host it's for, or undefined when it's for the app. */
  readonly host: string | undefined;
  /** The address it arrived at, as a browser there names it: a name, and a port if it isn't the scheme's own. */
  readonly address: string;
  /** Whether it asks for a WebSocket, which only ever goes in or is turned away. */
  readonly upgrade: boolean;
}

/** Something a viewer has open that can be closed on them. */
export interface Open {
  destroy(): unknown;
  once(event: "close", heard: () => void): unknown;
}

/** A request a gate lets in, as the viewer it's from. */
export interface Entering {
  readonly to: "enter";
  /** `url`, at another of the set's addresses the door is sending the viewer to, made to let them in there too: each address is a host of its own, which nothing the browser holds for this one reaches. */
  cross(url: URL): string;
  /** An address of the set's for `host`, one of the sandbox's that has none, for the viewer to be sent to: the gate's to give, since there are only so many and anyone it lets in can ask. One that's given can be opened already. It may take minutes to be, which is longer than a request lasts on its way through a tunnel, so after a few seconds the answer is `LATER`: it's still being set up, and asking again asks after the same one. */
  open(host: string): Promise<string | typeof LATER | undefined>;
  /** Keep hold of what the viewer has open, a WebSocket or a response on its way, to close it once they're let in no longer. */
  hold(open: Open): void;
}

/** What a gate decides of a request at one of its set's addresses: let in, answered by the gate itself (with a page of its own, say, which a WebSocket is never given: it's turned away), or turned away. */
export type Admission =
  | Entering
  | { readonly to: "answer"; answer(response: ServerResponse): void }
  | { readonly to: "refuse" };

/**
 * What stands in front of a set of the door's faces. Anyone who gets through reaches the whole sandbox, every account's password is `password`, and the dev server serves the project's source, so nothing at a set's address goes anywhere until its gate has decided on it. The gate is asked about every request and every WebSocket before the door, the dev server or the sandbox sees it, and whatever it reads of a request that's its own, such as a cookie, it takes out of one it lets in.
 */
export interface Gate {
  /** Decide on `request`, arriving at `at`. */
  admit(request: IncomingMessage, at: Arrival): Admission | Promise<Admission>;
}

export interface DoorOptions {
  /** The sandbox's control API. */
  readonly control: string;
  /** The host the dev server has inside the sandbox, if it has one. */
  readonly app: string | undefined;
  /** The port the dev server listens on, once it does. */
  readonly port: () => number | undefined;
}

/** What a request that came in by an entrance is marked with, once it's been let in and made ready for the dev server: the door has nothing more to do with it. The same in every copy of this module, since a dev server restarted may load another. */
const ARRIVED = Symbol.for("@saeris/terrarium/arrived");

const markArrived = (request: IncomingMessage): void => {
  Reflect.set(request, ARRIVED, true);
};

/** Whether a request came from another device, by an entrance, though it looks like one from this machine. */
export const hasArrived = (request: IncomingMessage): boolean =>
  Reflect.has(request, ARRIVED);

const ignore = (): void => {
  // Whoever it was has gone, and that's theirs to do.
};

/** What anything a gate turns away is answered with: the same every time, so it says nothing of the project, the sandbox, or why. */
export const REFUSAL = "This address is open only to those invited to it.\n";

const refuse = (response: ServerResponse): void => {
  response
    .writeHead(403, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer"
    })
    .end(REFUSAL);
};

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

    // Asked for by its sandbox host: a browser on the sandbox's proxy, or a PDS, to which the sandbox's addresses are real. Whoever had a PDS ask may be a viewer, so what acts on this machine is only for the app's own page to ask for there.
    const inSandbox = asked.replace(/:\d+$/u, "").toLowerCase() === app;

    if (
      inSandbox &&
      actsHere(request.url ?? "/") &&
      !isOwnPage(request.headers["sec-fetch-site"]?.toString())
    ) {
      refuse(response);

      return;
    }

    // Or seen to at an entrance.
    if (listening === undefined || inSandbox || hasArrived(request)) {
      next();

      return;
    }

    const faces = local(listening);
    const translate = translator(faces, app);
    const steering = steerLocally(app, listening);
    const host = faces.host(asked);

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

/** Change a request's headers wherever what reads it next may read them, `headers`, `headersDistinct` or `rawHeaders`: `change` gives a header's new value, or undefined to leave it out. */
export const rewrite = (
  request: IncomingMessage,
  change: (name: string, value: string) => string | undefined
): void => {
  // Read first: Node makes both from `rawHeaders` when they're first asked for.
  const { headers, headersDistinct } = request;
  const raw: string[] = [];

  for (let at = 0; at < request.rawHeaders.length; at += 2) {
    const name = request.rawHeaders[at] ?? "";
    const value = change(name.toLowerCase(), request.rawHeaders[at + 1] ?? "");

    if (value !== undefined) {
      raw.push(name, value);
    }
  }

  request.rawHeaders = raw;

  for (const [name, value] of Object.entries(headers)) {
    const changed =
      typeof value === "string" ? change(name, value) : (value ?? undefined);

    if (changed === undefined) {
      Reflect.deleteProperty(headers, name);
    } else {
      Reflect.set(headers, name, changed);
    }
  }

  for (const [name, values = []] of Object.entries(headersDistinct)) {
    const changed = values.flatMap((value) => change(name, value) ?? []);

    if (changed.length === 0) {
      Reflect.deleteProperty(headersDistinct, name);
    } else {
      Reflect.set(headersDistinct, name, changed);
    }
  }
};

/** What a hop between the browser and the dev server, such as a tunnel, says of itself, which a browser on this machine never does. */
const isForwarding = (name: string): boolean =>
  name === "forwarded" || name.startsWith("x-forwarded-");

/** The address `address`, one of `faces`', has at the door's own faces, where a browser on this machine would have been: undefined if it's none of theirs. */
const inward = (
  address: string,
  faces: Faces,
  port: number
): URL | undefined => {
  if (!URL.canParse(address)) {
    return undefined;
  }

  const url = new URL(address);

  if (!isAmong(faces, url.host)) {
    return undefined;
  }

  const host = faces.host(url.host);
  const here = local(port);

  // Joined, not resolved: a path may start with two slashes, which resolving would take for another address.
  return new URL(
    `${(host === undefined ? undefined : here.origin(host)) ?? here.app}${url.pathname}${url.search}`
  );
};

/**
 * Present a request for the app at one of `faces`' addresses as a browser on this machine would make it, at the dev server's own address. A framework builds a request's URL from its `Host`, and from any `x-forwarded-proto`, and refuses a form posted from another origin than that: through a tunnel, which says the request came over `https`, a Worker under `@cloudflare/vite-plugin` would take itself to be at `https://localhost:5173` and refuse every form from the tunnel's address. Vite also lets in only hosts it knows, which a tunnel's isn't, and goes on refusing any other. A page at one of the set's addresses is the page at this machine's address for the same host; an `Origin` from anywhere else is left as it is, for the app to refuse, and a `Referer` from anywhere else is left out.
 */
const present = (
  request: IncomingMessage,
  faces: Faces,
  port: number
): void => {
  rewrite(request, (name, value) =>
    isForwarding(name)
      ? undefined
      : name === "host"
        ? `localhost:${String(port)}`
        : name === "origin"
          ? (inward(value, faces, port)?.origin ?? value)
          : name === "referer"
            ? inward(value, faces, port)?.href
            : value
  );
};

/** Keep the browser at `GO` while `host` is given an address, on a page that asks again by itself: with no script, which its policy, like the gate's own pages', wouldn't let run. */
const wait = (response: ServerResponse, host: string): void => {
  response
    .writeHead(503, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "retry-after": String(ASKS_AGAIN)
    })
    .end(
      `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="refresh" content="${String(ASKS_AGAIN)}"><title>Setting up an address</title></head><body><p>An address for ${host} is being set up, which can take a few minutes. This page goes on to it by itself once it's ready.</p><p>If you were signing in and are then told it took too long, go back and start again: the address will be there.</p></body></html>`
    );
};

/** Send the browser on from `GO` to the address `to`, one of the sandbox's addresses, has among `faces`: the app's address there, or the one another of its hosts has, given one if it has none yet and the sandbox has the host, by way of `onward`, once a browser sent there would arrive: until then, it's kept on a page that waits. Anything but one of the sandbox's hosts is turned down, so the path sends a browser nowhere but the set it's in. */
const go = async (
  { control, app }: DoorOptions,
  faces: Faces,
  entering: Entering,
  request: IncomingMessage,
  response: ServerResponse,
  onward: (location: string) => string
): Promise<void> => {
  const to =
    new URL(request.url ?? "/", "http://localhost").searchParams.get("to") ??
    "";
  const url = URL.canParse(to) ? new URL(to) : undefined;

  if (url === undefined || !isSandboxHost(url.hostname)) {
    response
      .writeHead(400, { "content-type": "text/plain" })
      .end(`${GO} goes only to the sandbox's own hosts.`);

    return;
  }

  try {
    const origin =
      url.hostname === app
        ? faces.app
        : (faces.origin(url.hostname) ??
          // A link anyone can write asks for this, and every address is a tunnel: none is opened for a host there isn't.
          ((await isServed(control, url.hostname))
            ? await entering.open(url.hostname)
            : undefined));

    if (origin === undefined) {
      response
        .writeHead(404, { "content-type": "text/plain" })
        .end(`${url.hostname} has no address here.`);

      return;
    }

    if (origin === LATER) {
      wait(response, url.hostname);

      return;
    }

    response
      .writeHead(302, {
        location: onward(`${origin}${url.pathname}${url.search}${url.hash}`)
      })
      .end();
  } catch {
    // Why is the developer's to know, not the viewer's.
    response
      .writeHead(502, { "content-type": "text/plain" })
      .end(`${url.hostname} couldn't be given an address here.`);
  }
};

/** The headers that say who may keep a response: each cache between here and the browser reads the first of these it knows. Cloudflare's own order is `Cloudflare-CDN-Cache-Control`, `CDN-Cache-Control`, then `Cache-Control`, which a `Surrogate-Control` has it ignore. */
const CACHING: ReadonlySet<string> = new Set([
  "cache-control",
  "cdn-cache-control",
  "cloudflare-cdn-cache-control",
  "surrogate-control"
]);

/** A `Cache-Control` as a browser may still follow it, and nothing shared may. */
const privately = (said: string): string =>
  [
    "private",
    ...said
      .split(",")
      .map((directive) => directive.trim())
      .filter(
        (directive) =>
          directive !== "" &&
          !/^(?:public|private|s-maxage|proxy-revalidate)\b/iu.test(directive)
      )
  ].join(", ");

/** Keep every response out of the caches it passes on its way, whatever says otherwise: Vite tells a cache to keep a dependency for a year, and one that did would hand the project's source to whoever asked next, with no gate in between. */
const unshared = (response: ServerResponse): void => {
  const send = response.writeHead.bind(response);

  Object.defineProperty(response, "writeHead", {
    value: (...args: unknown[]): unknown => {
      let said = response.getHeader("cache-control");
      const kept = args.map((arg): unknown => {
        if (typeof arg !== "object" || arg === null) {
          return arg;
        }

        // As `writeHead` takes them: an object, pairs, or names and values in turn.
        const pairs: Array<[string, unknown]> = Array.isArray(arg)
          ? Array.isArray(arg[0])
            ? arg.map((pair: unknown[]) => [String(pair[0]), pair[1]])
            : arg.flatMap((name: unknown, at) =>
                at % 2 === 0 ? [[String(name), arg[at + 1]]] : []
              )
          : Object.entries(arg);
        const rest = pairs.filter(([name, value]) => {
          if (name.toLowerCase() === "cache-control") {
            said = String(value);
          }

          return !CACHING.has(name.toLowerCase());
        });

        return Array.isArray(arg) ? rest.flat() : Object.fromEntries(rest);
      });

      for (const name of CACHING) {
        response.removeHeader(name);
      }

      response.setHeader("cache-control", privately(String(said ?? "")));
      response.setHeader("cdn-cache-control", "no-store");
      response.setHeader("cloudflare-cdn-cache-control", "no-store");

      return Reflect.apply(send, undefined, kept);
    },
    writable: true,
    configurable: true
  });
};

/** A request's target the gate and the door can go on with: a path of its own address. One that starts with two slashes, or a slash and a backslash, is another site's address wherever a browser is sent to it, and one that isn't a path is for a proxy. */
const isPath = (target: string | undefined): target is string =>
  target !== undefined && /^\/(?![/\\])/u.test(target);

/** Whether a target is an XRPC method's, however it's written. It's the one kind of request a server passes on to another as it was made, which its headers go with: what a browser says there of where it came from would be taken for the next server's own page asking. Nothing answers to those headers there. The pages a PDS signs people in with do, and its script's requests, all of them elsewhere, so those keep theirs. */
const isXrpc = (target: string): boolean => {
  const { pathname } = new URL(target, "http://localhost");

  try {
    return /^\/xrpc(?:\/|$)/iu.test(decodeURIComponent(pathname));
  } catch {
    return true;
  }
};

/** The dev server an entrance leads into, once whoever arrived is let in. */
export interface Inside extends DoorOptions {
  readonly server: EventEmitter;
}

export interface EntranceOptions {
  /** What stands in front of it. */
  readonly gate: Gate;
  /** The other host of the sandbox's it's for, or undefined when it's for the app. */
  readonly host: string | undefined;
  /** The set it's one of the addresses of, once that's known: nothing gets in before. */
  readonly faces: () => Faces | undefined;
  /** What it leads into, while there is a dev server: nothing gets in otherwise. */
  readonly inside: () => Inside | undefined;
}

export interface Entrance extends AsyncDisposable {
  /** Where it listens, on this machine alone, for a tunnel to reach. */
  readonly target: string;
}

/**
 * The way in from one of a set's addresses: a listener of its own, on the loopback at a port of its own, which is what a tunnel to that address is given to reach. A tunnel is never given the dev server's own port, so there's no way from outside to the dev server but through here, and here everything meets the gate first. Which of the sandbox's hosts a request is for is this listener's to say, never the request's: its `Host` is whatever the tunnel, or whoever wrote it, made it. And once this is closed, or the process is gone, a tunnel left behind has nothing at the end of it.
 *
 * Whoever the gate lets in goes on in this process. The door's path is answered, and so is another of the sandbox's hosts, as the door answers at `.localhost`; a request for the app is handed to the dev server as a browser on this machine would make it, and leaves with the set's addresses. A WebSocket for the app, such as Vite's hot reloading, goes on in the same way. Anything else Node can hear, such as a `CONNECT`, has no listener here, so it goes nowhere.
 */
export const entrance = async ({
  gate,
  host,
  faces: known,
  inside
}: EntranceOptions): Promise<Entrance> => {
  // Checked here as well as by its type: without a gate, this would let anyone into everything.
  if (typeof (gate as Partial<Gate> | undefined)?.admit !== "function") {
    throw new TypeError("terrarium: an entrance is opened only behind a gate.");
  }

  /** What the gate decides of a request arriving here, and where it goes if it's let in: undefined if there's nowhere, or it's nothing to go on with. */
  const decide = async (
    request: IncomingMessage,
    upgrade: boolean
  ): Promise<
    { at: Arrival; into: Inside; port: number; decision: Admission } | undefined
  > => {
    const faces = known();
    const origin = host === undefined ? faces?.app : faces?.origin(host);

    if (
      faces === undefined ||
      origin === undefined ||
      inside() === undefined ||
      !isPath(request.url)
    ) {
      return undefined;
    }

    const at = { faces, host, address: new URL(origin).host, upgrade };
    const decision = await gate.admit(request, at);
    // Looked for once it's decided: the dev server may have been restarted meanwhile.
    const into = inside();
    const port = into?.port();

    return into === undefined || port === undefined
      ? undefined
      : { at, into, port, decision };
  };

  const enter = async (
    { faces, address }: Arrival,
    entering: Entering,
    into: Inside,
    port: number,
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> => {
    /** A location at another of the set's addresses, made to let the viewer in there. */
    const onward = (location: string): string => {
      if (!URL.canParse(location)) {
        return location;
      }

      const url = new URL(location);

      return url.host !== address && isAmong(faces, url.host)
        ? entering.cross(url)
        : location;
    };
    const translated = translator(faces, into.app, port);
    const translate = (location: string): string =>
      onward(translated(location));

    entering.hold(response);

    // At any address: another app in the sandbox is a dev server of someone's too.
    if (actsHere(request.url ?? "/")) {
      refuse(response);

      return;
    }

    if (new URL(request.url ?? "/", "http://localhost").pathname === GO) {
      await go(into, faces, entering, request, response, onward);

      return;
    }

    if (host !== undefined) {
      // Asked for at its address here, whatever the `Host` it came with.
      const xrpc = isXrpc(request.url ?? "/");

      rewrite(request, (name, value) =>
        isForwarding(name) || (xrpc && name.startsWith("sec-fetch-"))
          ? undefined
          : name === "host"
            ? address
            : value
      );
      await face(into.control, host, request, response, translate, STEER_BY_GO);

      return;
    }

    present(request, faces, port);
    markArrived(request);
    relocate(response, translate);

    if (request.method !== "HEAD") {
      steerPages(response, STEER_BY_GO);
    }

    into.server.emit("request", request, response);
  };

  const server = createServer();
  const upgraded = new Set<Duplex>();

  server.on("request", (request, response) => {
    // Heard from the start, before anything is waited for: with nobody listening, whoever hangs up on a request would take the process down.
    request.on("error", ignore);
    response.on("error", ignore);
    unshared(response);

    void (async (): Promise<void> => {
      try {
        const decided = await decide(request, false);

        if (decided?.decision.to === "enter") {
          const { at, decision, into, port } = decided;

          await enter(at, decision, into, port, request, response);
        } else if (decided?.decision.to === "answer") {
          decided.decision.answer(response);
        } else {
          refuse(response);
        }
      } catch {
        // Whatever went wrong, nobody is let in by it, nor told of it.
        if (response.headersSent) {
          response.destroy();
        } else {
          refuse(response);
        }
      }
    })();
  });

  server.on("upgrade", (request, socket, head) => {
    socket.on("error", ignore);
    upgraded.add(socket);
    socket.once("close", () => {
      upgraded.delete(socket);
    });

    void (async (): Promise<void> => {
      try {
        const decided = await decide(request, true);

        // Only the app has anything here to take a WebSocket. One for another of the sandbox's hosts, such as a PDS's firehose, would go to the app's dev server, which says nothing to one it doesn't know.
        if (
          decided?.decision.to !== "enter" ||
          host !== undefined ||
          socket.destroyed
        ) {
          socket.destroy();

          return;
        }

        const { at, decision, into, port } = decided;

        decision.hold(socket);
        present(request, at.faces, port);
        markArrived(request);
        into.server.emit("upgrade", request, socket, head);
      } catch {
        socket.destroy();
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address();

  return {
    target: `http://127.0.0.1:${String(typeof address === "object" ? address?.port : address)}`,
    [Symbol.asyncDispose]: once(async () => {
      const closed = new Promise((resolve) => {
        server.close(resolve);
      });

      for (const socket of upgraded) {
        socket.destroy();
      }

      server.closeAllConnections();
      await closed;
    })
  };
};
