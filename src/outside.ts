import { createHash } from "node:crypto";
import type { EventEmitter } from "node:events";
import { request as forward, IncomingMessage, ServerResponse } from "node:http";
import { Duplex } from "node:stream";
import { buffer } from "node:stream/consumers";
import {
  isSandboxHost,
  PROXY_UNOWNED_HEADER,
  PROXY_URL_HEADER,
  SANDBOX_TLDS
} from "./hosts";
import { undoing } from "./lifetime";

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
 * One way a browser outside the sandbox reaches the dev server, and the sandbox's other hosts through it: the address the app has that way, and the address each other host has. The door's own is at `.localhost`, which reaches only this machine; another device needs another, such as a tunnel for each host, whose addresses are whatever the tunnels are given. A request at one of them is answered, and translated, with the same set's addresses, so a browser that came in at one stays among them. Each is an origin, such as `https://quiet-river.trycloudflare.com`.
 */
export interface Faces {
  /** The app's address. */
  readonly app: string;
  /** The address `host`, another of the sandbox's hosts, has, if it has one yet. */
  origin(host: string): string | undefined;
  /** Give `host` an address, such as by opening a tunnel to it, if it can have one. */
  open(host: string): Promise<string | undefined>;
  /** The other host of the sandbox's that a request arriving with `Host: authority` is for, if it's one of these addresses. */
  host(authority: string): string | undefined;
}

/** The door's own faces: the app at the dev server's own address, and any other of the sandbox's hosts under `.localhost` there. Every host has an address already, so none is ever opened. */
const local = (port: number): Omit<Faces, "open"> => ({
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

/** Where a request from outside arrived: at one of a set's addresses, for the app or for another of the sandbox's hosts. */
export interface Arrival {
  readonly faces: Faces;
  /** The other host it's for, or undefined when it's for the app. */
  readonly host: string | undefined;
}

/** What `authority` is among `faces`' addresses, if it's one of them. Only one of the sandbox's own hosts is taken for another host: the door asks the sandbox for it, which would send anything else on to the network. */
const arrivalAt = (faces: Faces, authority: string): Arrival | undefined => {
  const asked = authority.toLowerCase();

  if (asked === new URL(faces.app).host) {
    return { faces, host: undefined };
  }

  const host = faces.host(asked);

  return host !== undefined && isSandboxHost(host)
    ? { faces, host }
    : undefined;
};

/** A request a gate lets in, as the viewer it's from. */
export interface Entering {
  readonly to: "enter";
  /** `url`, at another of the set's addresses the door is sending the viewer to, made to let them in there too: each address is a host of its own, which nothing the browser holds for this one reaches. */
  cross(url: URL): string;
  /** Keep hold of a WebSocket the viewer opened, to close it once they're let in no longer. */
  hold(socket: Duplex): void;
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

/** Where a request arrived among a set's addresses, and the gate in front of them. */
export interface Arriving extends Arrival {
  readonly gate: Gate;
}

/** The sets of faces a door answers at beside its own at `.localhost`, which come and go while the dev server runs, as tunnels do. */
export interface FaceSets {
  /** Answer at `faces`' addresses, behind `gate`, until what this returns is called, or disposed of. */
  add(faces: Faces, gate: Gate): (() => void) & Disposable;
  /** Where a request arriving with `Host: authority` arrived, if at one of these sets' addresses. */
  find(authority: string): Arriving | undefined;
}

export const faceSets = (): FaceSets => {
  const sets = new Set<{ readonly faces: Faces; readonly gate: Gate }>();

  return {
    add(faces, gate) {
      // Checked here as well as by its type: a set with no gate would let anyone into everything.
      if (typeof (gate as Partial<Gate> | undefined)?.admit !== "function") {
        throw new TypeError(
          "terrarium: a set of faces is answered at only behind a gate."
        );
      }

      const set = { faces, gate };

      sets.add(set);

      return undoing(() => {
        sets.delete(set);
      });
    },
    find(authority) {
      for (const { faces, gate } of sets) {
        const arrival = arrivalAt(faces, authority);

        if (arrival !== undefined) {
          return { ...arrival, gate };
        }
      }

      return undefined;
    }
  };
};

export interface DoorOptions {
  /** The sandbox's control API. */
  readonly control: string;
  /** The host the dev server has inside the sandbox, if it has one. */
  readonly app: string | undefined;
  /** The port the dev server listens on, once it does. */
  readonly port: () => number | undefined;
  /** The faces it answers at beside its own. */
  readonly faces: FaceSets;
}

/** Requests that came in at another set's address for the app, which the door's step has made ready for the dev server: the door has nothing more to do with them. */
const arrived = new WeakSet<IncomingMessage>();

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

    // Asked for by its sandbox host: a browser on the sandbox's proxy, or a PDS, to which the sandbox's addresses are real. Or seen to on the doorstep.
    if (
      listening === undefined ||
      asked.replace(/:\d+$/u, "") === app ||
      arrived.has(request)
    ) {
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

/** Change a request's headers wherever what reads it next may read them, `headers` or `rawHeaders`: `change` gives a header's new value, or undefined to leave it out. */
export const rewrite = (
  request: IncomingMessage,
  change: (name: string, value: string) => string | undefined
): void => {
  const raw: string[] = [];

  for (let at = 0; at < request.rawHeaders.length; at += 2) {
    const name = request.rawHeaders[at] ?? "";
    const value = change(name.toLowerCase(), request.rawHeaders[at + 1] ?? "");

    if (value !== undefined) {
      raw.push(name, value);
    }
  }

  request.rawHeaders = raw;

  for (const [name, value] of Object.entries(request.headers)) {
    const changed =
      typeof value === "string" ? change(name, value) : (value ?? undefined);

    if (changed === undefined) {
      Reflect.deleteProperty(request.headers, name);
    } else {
      Reflect.set(request.headers, name, changed);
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
  const arrival = arrivalAt(faces, url.host);
  const here = local(port);
  const origin =
    arrival === undefined
      ? undefined
      : arrival.host === undefined
        ? here.app
        : here.origin(arrival.host);

  return origin === undefined
    ? undefined
    : new URL(`${url.pathname}${url.search}`, origin);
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

/** Send the browser on from `GO` to the address `to`, one of the sandbox's addresses, has among `faces`: the app's address there, or the one another of its hosts has, given one if it has none yet, by way of `onward`. Anything but one of the sandbox's hosts is turned down, so the path sends a browser nowhere but the set it's in. */
const go = async (
  faces: Faces,
  app: string | undefined,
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
        : (faces.origin(url.hostname) ?? (await faces.open(url.hostname)));

    if (origin === undefined) {
      response
        .writeHead(404, { "content-type": "text/plain" })
        .end(`${url.hostname} has no address here.`);

      return;
    }

    response
      .writeHead(302, {
        location: onward(`${origin}${url.pathname}${url.search}${url.hash}`)
      })
      .end();
  } catch (error) {
    response
      .writeHead(502, { "content-type": "text/plain" })
      .end(
        `${url.hostname} couldn't be given an address here: ${error instanceof Error ? error.message : String(error)}`
      );
  }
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

/** What `arriving`'s gate decides of `request`: turned away if the gate fails to decide. */
const admission = async (
  { gate, ...at }: Arriving,
  request: IncomingMessage
): Promise<Admission> => {
  try {
    return await gate.admit(request, at);
  } catch {
    return { to: "refuse" };
  }
};

/**
 * The door's step, in front of everything the dev server does with a request or a WebSocket, Vite's refusal of a host it doesn't know included: what arrives at another set's address is seen to here, once the set's gate has let it in. The door's path is answered, and so is another of the sandbox's hosts, as the door answers at `.localhost`; a request for the app goes on as a browser on this machine would make it, and leaves with the set's addresses. A WebSocket for the app, such as Vite's hot reloading, goes on in the same way. Anything at no set's address goes on as it came.
 */
export const doorstep = (
  server: EventEmitter,
  { control, app, port, faces }: DoorOptions
): void => {
  const emit = server.emit.bind(server);

  const enter = (
    { faces: arrivedAt, host }: Arrival,
    entering: Entering,
    listening: number,
    request: IncomingMessage,
    response: ServerResponse
  ): void => {
    const here = (request.headers.host ?? "").toLowerCase();
    /** A location at another of the set's addresses, made to let the viewer in there. */
    const onward = (location: string): string => {
      if (!URL.canParse(location)) {
        return location;
      }

      const url = new URL(location);

      return url.host !== here && arrivalAt(arrivedAt, url.host) !== undefined
        ? entering.cross(url)
        : location;
    };
    const translated = translator(arrivedAt, app, listening);
    const translate = (location: string): string =>
      onward(translated(location));

    if (new URL(request.url ?? "/", "http://localhost").pathname === GO) {
      void go(arrivedAt, app, request, response, onward);

      return;
    }

    if (host !== undefined) {
      rewrite(request, (name, value) =>
        isForwarding(name) ? undefined : value
      );
      void face(control, host, request, response, translate, STEER_BY_GO);

      return;
    }

    present(request, arrivedAt, listening);
    arrived.add(request);
    relocate(response, translate);

    if (request.method !== "HEAD") {
      steerPages(response, STEER_BY_GO);
    }

    emit("request", request, response);
  };

  /** Whatever arrived at a set's address, once its gate has decided: only a request or a WebSocket it lets in goes on, and anything else is turned away. */
  const decided = (
    arrival: Arriving,
    decision: Admission,
    listening: number,
    event: string | symbol,
    request: IncomingMessage,
    args: unknown[]
  ): void => {
    const [, second] = args;

    if (second instanceof ServerResponse) {
      if (event === "request" && decision.to === "enter") {
        enter(arrival, decision, listening, request, second);
      } else if (event === "request" && decision.to === "answer") {
        decision.answer(second);
      } else {
        refuse(second);
      }

      return;
    }

    if (!(second instanceof Duplex)) {
      return;
    }

    if (event !== "upgrade" || decision.to !== "enter") {
      second.destroy();

      return;
    }

    decision.hold(second);

    if (arrival.host === undefined) {
      present(request, arrival.faces, listening);
    }

    emit(event, ...args);
  };

  Object.defineProperty(server, "emit", {
    value: (event: string | symbol, ...args: unknown[]): boolean => {
      const [request] = args;
      const listening = port();

      if (!(request instanceof IncomingMessage) || listening === undefined) {
        return emit(event, ...args);
      }

      const arrival = faces.find(request.headers.host ?? "");

      if (arrival === undefined) {
        return emit(event, ...args);
      }

      // Everything at another set's address, WebSockets included, passes its gate here, before the door, the dev server or the sandbox has any of it.
      void (async (): Promise<void> => {
        decided(
          arrival,
          await admission(arrival, request),
          listening,
          event,
          request,
          args
        );
      })();

      return true;
    },
    // As a method of the server's own would be, so whatever comes after can wrap it in turn.
    writable: true,
    configurable: true
  });
};
