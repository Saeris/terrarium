import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline";
// Not the globals, which a test's fake timers take the place of in this process.
import { clearTimeout, setTimeout } from "node:timers";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as v from "valibot";
import { WebSocket } from "ws";
import { echo, outputLines, type Reporter } from "../events";
import { PortInUseError } from "../free-port";
import { inert } from "../inert";
import { once } from "../lifetime";
import { temporaryDirectory } from "../temporary";
import { helperEnv } from "./helper-env";
import { lastPrinted } from "./ready";
import {
  DEFAULT_REFERENCE_PDS,
  EXIT_PORT_IN_USE,
  referencePdsNames,
  type ReferencePdsNames
} from "./reference-names";

/**
 * The reference PDS, `@atproto/pds`, as a second engine: the same code bsky.social runs, for accounts that must behave exactly as theirs do, and for testing atproto spaces between two implementations. Unlike Cirrus it's multi-user, so every account on it shares one host, `https://reference.terrarium.test`, as bsky.social's accounts share theirs. A sandbox can run several, each a process of its own with its own host, keys and data, as two hosting providers' servers are.
 *
 * It runs on Node with SQLite, in a process of its own preloaded with `@saeris/terrarium/register`: that keeps its requests, and the interception that catches them, out of the process the sandbox is in. Optional: install `@atproto/pds` (`^0.6.1`, the spaces beta) to use it.
 */

/** The release of `@atproto/pds` this engine is written against, at the same spaces beta (`@atproto/space` 0.1.0) as Cirrus 0.20.2's. */
export const REFERENCE_VERSION = "0.6.1";

const find = (name: string): string => {
  const found = [`../../dist/${name}`, `./${name}`, `../${name}`]
    .map((path) => fileURLToPath(new URL(path, import.meta.url)))
    .find((path) => existsSync(path));

  if (found === undefined) {
    throw new Error(
      `${name} is missing: build Terrarium with \`vp pack\` before using the reference PDS.`
    );
  }

  return found;
};

/** What the reference PDS keeps secret, kept with the sandbox so a restart keeps every session and identity. */
export interface ReferenceSecrets {
  readonly jwtSecret: string;
  readonly adminPassword: string;
  /** The secp256k1 key it signs its accounts' PLC operations with, hex. */
  readonly rotationKey: string;
}

export interface ReferenceOptions {
  readonly secrets: ReferenceSecrets;
  /** Where it is and the domain its accounts' handles are under: the default one's, `reference.terrarium.test` and `reference.test`, when left out. */
  readonly names?: ReferencePdsNames | undefined;
  /** The host it listens on: this machine's loopback, unless the sandbox is serving a LAN. */
  readonly host: string;
  /** The port it listens on, or 0 for whichever is free as it binds one. It also answers there for clients nothing intercepts. */
  readonly port: number;
  /** A control API its interception forwards the sandbox's addresses to. */
  readonly control: string;
  /** Where to keep its databases and blobs. A temporary directory, removed on dispose, when left out. */
  readonly dir?: string | undefined;
  /** Where to report what it prints, and its exit if it stops on its own. */
  readonly report?: Reporter | undefined;
  /** How long it has to say it's ready before its start is given up on. `READY_MS` when left out. */
  readonly readyMs?: number | undefined;
  /** Aborted to give up on its start, which fails with the reason. Once it's ready, `dispose` stops it. */
  readonly signal?: AbortSignal | undefined;
}

export interface ReferenceEngine {
  /** Send a request to the PDS, as if it arrived at its hostname. */
  fetch(request: Request): Promise<Response>;
  /** Open its firehose, which `hear` listens to from before it opens, so nothing it says first is missed. */
  upgrade(url: string, hear?: (socket: WebSocket) => void): Promise<WebSocket>;
  /** Settled when its process ends, with how, and the last of what it printed. */
  readonly died: Promise<string>;
  /** Where it really listens: Terrarium's own traffic, which an interceptor must let through. */
  readonly runtime: string;
  /** Stop its process, and remove its temporary directory if it has one. Disposing again waits on the first. */
  dispose(): Promise<void>;
}

/** How long the reference PDS has to say it's ready: over twice the 80 seconds its first start took on a saturated machine (the README's figures), nearly all of it Node loading `@atproto/pds`. Past it, the start has hung, and waiting longer only holds up whatever is waiting on the sandbox. */
const READY_MS = 180_000;

/** Headers that describe one hop, not the request. */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "host"
]);

/** A request on to the PDS's port, saying the host and scheme it was addressed to, which `fetch` won't let a caller set. */
export const forward = async (
  request: Request,
  { host, port }: { host: string; port: number }
): Promise<Response> => {
  const url = new URL(request.url);
  const headers: Record<string, string> = {};

  for (const [name, value] of request.headers) {
    if (!HOP_BY_HOP.has(name)) {
      headers[name] = value;
    }
  }

  headers["host"] = url.host;
  headers["x-forwarded-proto"] = "https";
  // Asked for its answer uncompressed, as a `fetch` hands a body on: every consumer reads it as it is, and a browser on the proxy, a preloaded process and a Playwright page would otherwise each get bytes they can't read, or decode twice.
  headers["accept-encoding"] = "identity";

  const body =
    request.method === "GET" || request.method === "HEAD"
      ? undefined
      : Buffer.from(await request.arrayBuffer());

  return new Promise((resolve, reject) => {
    const asking = httpRequest(
      {
        host,
        port,
        method: request.method,
        path: `${url.pathname}${url.search}`,
        headers: {
          ...headers,
          ...(body !== undefined && { "content-length": String(body.length) })
        }
      },
      (incoming) => {
        const chunks: Buffer[] = [];

        incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
        incoming.on("end", () => {
          const answer = new Headers();

          for (const [name, value] of Object.entries(incoming.headers)) {
            for (const each of [value ?? []].flat()) {
              answer.append(name, each);
            }
          }

          const status = incoming.statusCode ?? 502;
          const empty =
            status === 204 || status === 304 || request.method === "HEAD";

          resolve(
            new Response(empty ? null : Buffer.concat(chunks), {
              status,
              headers: answer
            })
          );
        });
        incoming.on("error", reject);
      }
    );

    asking.on("error", reject);
    asking.end(body);
  });
};

const readySchema = v.object({
  ready: v.literal(true),
  /** The port it listens on. */
  port: v.number()
});

/** The port it says it listens on, if a line on its stdout is the one that says it's ready. Any other, JSON or not, such as a `console.log({ a: 1 })` somewhere in its process, is something it printed. */
const readyAt = (line: string): number | undefined => {
  try {
    return v.parse(readySchema, JSON.parse(line)).port;
  } catch {
    return undefined;
  }
};

/** How much of the reference PDS's own logging to show, for finding out why it refused something: `TERRARIUM_REFERENCE_LOG=info`, for one. */
const LOG_LEVEL = process.env["TERRARIUM_REFERENCE_LOG"];

/** Whether Mock Service Worker, an optional peer, is installed where Terrarium is: the interception the PDS's process is preloaded with is built on it. */
const hasMsw = (): boolean => {
  try {
    createRequire(import.meta.url).resolve("msw/package.json");

    return true;
  } catch {
    return false;
  }
};

export const startReference = async ({
  secrets,
  names = referencePdsNames(DEFAULT_REFERENCE_PDS),
  host,
  port,
  control,
  dir,
  report,
  readyMs = READY_MS,
  signal
}: ReferenceOptions): Promise<ReferenceEngine> => {
  if (!hasMsw()) {
    throw new Error(
      "The reference PDS needs msw installed beside @atproto/pds: its process is preloaded with @saeris/terrarium/register, which intercepts its requests with it. Add msw (^3.0.0)."
    );
  }

  // What's started is let go, last first, if it never gets as far as ready: its process, then its temporary directory.
  await using starting = new AsyncDisposableStack();
  const data = dir ?? starting.use(await temporaryDirectory()).path;

  /** Where this process reaches it: on every address, the loopback is one. Its port once it says which. */
  const at = { host: host === "0.0.0.0" ? "127.0.0.1" : host, port };

  await mkdir(join(data, "blobs"), { recursive: true });

  const child: ChildProcess = spawn(
    process.execPath,
    [
      "--import",
      pathToFileURL(find("register.mjs")).href,
      find("reference-child.mjs")
    ],
    {
      stdio: ["pipe", "pipe", "pipe"],
      env: helperEnv({
        // How this process was told to find its modules, as Yarn's Plug'n'Play tells it: the PDS is found the same way. A group host isn't given it, being a program of its own.
        ...(process.env["NODE_OPTIONS"] !== undefined && {
          NODE_OPTIONS: process.env["NODE_OPTIONS"]
        }),
        TERRARIUM_URL: control,
        // Nothing it does leaves the sandbox: a request to anywhere else is refused, and says so on stderr.
        TERRARIUM_UNOWNED: "refuse",
        PDS_HOSTNAME: names.host,
        // The PDS has no setting for the host it listens on, so the child sets it.
        TERRARIUM_REFERENCE_HOST: host,
        PDS_PORT: String(port),
        PDS_DATA_DIRECTORY: data,
        PDS_BLOBSTORE_DISK_LOCATION: join(data, "blobs"),
        PDS_JWT_SECRET: secrets.jwtSecret,
        PDS_ADMIN_PASSWORD: secrets.adminPassword,
        PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX: secrets.rotationKey,
        PDS_DID_PLC_URL: "https://plc.directory",
        PDS_SERVICE_HANDLE_DOMAINS: `.${names.handleDomain}`,
        PDS_INVITE_REQUIRED: "false",
        PDS_DEV_MODE: "true",
        // Its requests never reach the network, so there's nothing to protect, and the sandbox's addresses would look private.
        PDS_DISABLE_SSRF_PROTECTION: "true",
        PDS_RATE_LIMITS_ENABLED: "false",
        PDS_CRAWLERS: "",
        // Its logs, at the level `TERRARIUM_REFERENCE_LOG` names, on this process's stderr; none without it.
        LOG_ENABLED: String(LOG_LEVEL !== undefined),
        ...(LOG_LEVEL !== undefined && { LOG_LEVEL })
      })
    }
  );
  /** The last of what it printed, on stdout and stderr, for saying why it was never ready, or why it stopped. */
  const printed = lastPrinted();
  const errors = report && outputLines(report, "stderr");
  let stopping = false;
  let ready = false;

  child.stderr?.on("data", (chunk: Buffer) => {
    printed.add(chunk.toString("utf8"));
    errors?.(chunk);
  });

  if (LOG_LEVEL !== undefined && child.stderr) {
    echo(child.stderr);
  }

  const exited = new Promise<number | null>((resolve) => {
    child.once("exit", resolve);
    child.once("error", () => {
      resolve(null);
    });
  });

  child.once("exit", (code) => {
    if (!stopping) {
      report?.({
        kind: "lifecycle",
        failed: true,
        data: { state: "exited", code }
      });
    }
  });

  // Asked to stop by closing its input, which works on every platform, unlike a signal on Windows; asked again by a signal if it hasn't in five seconds, when it takes a second or two at most; and killed if that doesn't, since it answers a signal by the same shutdown, which is what hung. One that never got as far as ready is signalled at once: until it has loaded it doesn't hear its input close, and it has nothing to finish.
  starting.defer(async () => {
    stopping = true;
    child.stdin?.end();

    const grace = ready ? 5000 : 0;
    const timeout = setTimeout(() => {
      child.kill();
    }, grace);
    const kill = setTimeout(() => {
      child.kill("SIGKILL");
    }, grace + 1000);

    await exited;
    clearTimeout(timeout);
    clearTimeout(kill);
  });

  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    // Read to the end, not just to the ready line: a pipe nobody reads fills up and stops the PDS mid-write.
    const lines = createInterface({ input: child.stdout ?? process.stdin });
    const seconds = readyMs / 1000;
    const timer = setTimeout(() => {
      reject(
        new Error(
          `The reference PDS wasn't ready after ${String(seconds)} second${seconds === 1 ? "" : "s"}, and was stopped.${printed.said()}`
        )
      );
    }, readyMs);

    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error(String(signal.reason))
      );
    });

    lines.on("line", (line) => {
      const listening = ready ? undefined : readyAt(line);

      if (listening !== undefined) {
        ready = true;
        at.port = listening;
        clearTimeout(timer);
        resolve();

        return;
      }

      printed.add(`${line}\n`);
      report?.({ kind: "output", data: { stream: "stdout", line } });

      if (LOG_LEVEL !== undefined) {
        process.stderr.write(`${inert(line)}\n`);
      }
    });
    child.once("exit", (code) => {
      if (!ready) {
        clearTimeout(timer);
        reject(
          new (code === EXIT_PORT_IN_USE ? PortInUseError : Error)(
            `The reference PDS stopped before it was ready (exit ${String(code)}).${printed.said()}`
          )
        );
      }
    });
  });

  // Ready: stopping it is the engine's to do now.
  const stop = starting.move();
  const dispose = once(async () => stop.disposeAsync());
  const died = async (): Promise<string> => {
    const code = await exited;

    return `${child.signalCode ?? `exit ${String(code)}`}.${printed.said()}`;
  };

  return {
    runtime: `http://${at.host}:${String(at.port)}`,
    fetch: async (request) => forward(request, at),
    async upgrade(url, hear) {
      const { pathname, search } = new URL(url);
      const socket = new WebSocket(
        `ws://${at.host}:${String(at.port)}${pathname}${search}`
      );

      hear?.(socket);

      await new Promise<void>((resolve, reject) => {
        socket.once("open", () => {
          resolve();
        });
        socket.once("error", reject);
      });

      return socket;
    },
    died: died(),
    dispose
  };
};
