import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as v from "valibot";
import { WebSocket } from "ws";
import { outputLines, type Reporter } from "../events";
import { once } from "../lifetime";

/**
 * The reference PDS, `@atproto/pds`, as a second engine: the same code bsky.social runs, for accounts that must behave exactly as theirs do, and for testing atproto spaces between two implementations. Unlike Cirrus it's multi-user, so every account on it shares one host, `https://reference.terrarium.test`, as bsky.social's accounts share theirs.
 *
 * It runs on Node with SQLite, in a process of its own preloaded with `@saeris/terrarium/register`: that keeps its requests, and the interception that catches them, out of the process the sandbox is in. Optional: install `@atproto/pds` (`^0.6.1`, the spaces beta) to use it.
 */

/** Where every account on the reference PDS lives. */
export const REFERENCE_HOST = "reference.terrarium.test";

/** The domain its accounts' handles are under, as bsky.social's are under `.bsky.social`: it answers for these itself, and looks every other handle up as anyone would. */
export const REFERENCE_HANDLE_DOMAIN = "reference.test";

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
  /** The host it listens on: this machine's loopback, unless the sandbox is serving a LAN. */
  readonly host: string;
  /** The port it listens on. It also answers there for clients nothing intercepts. */
  readonly port: number;
  /** A control API its interception forwards the sandbox's addresses to. */
  readonly control: string;
  /** Where to keep its databases and blobs. A temporary directory, removed on dispose, when left out. */
  readonly dir?: string | undefined;
  /** Where to report what it prints, and its exit if it stops on its own. */
  readonly report?: Reporter | undefined;
  /** How long it has to say it's ready before its start is given up on. `READY_MS` when left out. */
  readonly readyMs?: number | undefined;
}

export interface ReferenceEngine {
  /** Send a request to the PDS, as if it arrived at its hostname. */
  fetch(request: Request): Promise<Response>;
  /** Open its firehose. */
  upgrade(url: string): Promise<WebSocket>;
  /** Where it really listens: Terrarium's own traffic, which an interceptor must let through. */
  readonly runtime: string;
  /** Stop its process, and remove its temporary directory if it has one. Disposing again waits on the first. */
  dispose(): Promise<void>;
}

/** How long the reference PDS has to say it's ready: over twice the 80 seconds its first start took on a saturated machine (the README's figures), nearly all of it Node loading `@atproto/pds`. Past it, the start has hung, and waiting longer only holds up whatever is waiting on the sandbox. */
const READY_MS = 180_000;

/** A port nothing is listening on right now, as the system gives one. */
const probePort = async (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = createServer();

    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;

      probe.close(() => {
        resolve(port);
      });
    });
  });

/** How long a port handed out is kept from being handed out again: long enough for whatever asked to have bound it, the slowest being the reference PDS. */
const HELD_MS = 60_000;

/**
 * Hands out ports nothing is listening on, never the same one twice within `HELD_MS`: a port is free from when it's found until whatever asked for it binds it, and a sandbox starts several things at once, so the system could give two of them the same one. Another process can still take a port in that gap, which only what binds its own port avoids.
 */
export const portsFrom = (
  probe: () => Promise<number>
): (() => Promise<number>) => {
  const held = new Set<number>();

  return async () => {
    for (;;) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each try waits for the one before it to have found a port already handed out.
      const port = await probe();

      if (!held.has(port)) {
        held.add(port);
        setTimeout(() => held.delete(port), HELD_MS).unref();

        return port;
      }
    }
  };
};

/** A port nothing is listening on, for a PDS, a group host or a console to take. */
export const freePort = portsFrom(probePort);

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

const readySchema = v.object({ ready: v.literal(true) });

/** Whether a line on its stdout is the one that says it's ready. Any other, JSON or not, such as a `console.log({ a: 1 })` somewhere in its process, is something it printed. */
const saysReady = (line: string): boolean => {
  try {
    return v.is(readySchema, JSON.parse(line));
  } catch {
    return false;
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
  host,
  port,
  control,
  dir,
  report,
  readyMs = READY_MS
}: ReferenceOptions): Promise<ReferenceEngine> => {
  if (!hasMsw()) {
    throw new Error(
      "The reference PDS needs msw installed beside @atproto/pds: its process is preloaded with @saeris/terrarium/register, which intercepts its requests with it. Add msw (^3.0.0)."
    );
  }

  // What's started is let go, last first, if it never gets as far as ready: its process, then its temporary directory.
  await using starting = new AsyncDisposableStack();
  const data = dir ?? (await mkdtemp(join(tmpdir(), "terrarium-reference-")));

  if (dir === undefined) {
    starting.defer(async () =>
      rm(data, { recursive: true, force: true, maxRetries: 5 })
    );
  }

  /** Where this process reaches it: on every address, the loopback is one. */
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
      env: {
        ...process.env,
        TERRARIUM_URL: control,
        // Nothing it does leaves the sandbox: a request to anywhere else is refused, and says so on stderr.
        TERRARIUM_UNOWNED: "refuse",
        PDS_HOSTNAME: REFERENCE_HOST,
        // The PDS has no setting for the host it listens on, so the child sets it.
        TERRARIUM_REFERENCE_HOST: host,
        PDS_PORT: String(port),
        PDS_DATA_DIRECTORY: data,
        PDS_BLOBSTORE_DISK_LOCATION: join(data, "blobs"),
        PDS_JWT_SECRET: secrets.jwtSecret,
        PDS_ADMIN_PASSWORD: secrets.adminPassword,
        PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX: secrets.rotationKey,
        PDS_DID_PLC_URL: "https://plc.directory",
        PDS_SERVICE_HANDLE_DOMAINS: `.${REFERENCE_HANDLE_DOMAIN}`,
        PDS_INVITE_REQUIRED: "false",
        PDS_DEV_MODE: "true",
        // Its requests never reach the network, so there's nothing to protect, and the sandbox's addresses would look private.
        PDS_DISABLE_SSRF_PROTECTION: "true",
        PDS_RATE_LIMITS_ENABLED: "false",
        PDS_CRAWLERS: "",
        // Its logs, at the level `TERRARIUM_REFERENCE_LOG` names, on this process's stderr; none without it.
        LOG_ENABLED: String(LOG_LEVEL !== undefined),
        ...(LOG_LEVEL !== undefined && { LOG_LEVEL })
      }
    }
  );
  /** What it printed before it was ready, on stdout and stderr, for saying why it never was. */
  const printed: string[] = [];
  const errors = report && outputLines(report, "stderr");
  let stopping = false;
  let ready = false;

  child.stderr?.on("data", (chunk: Buffer) => {
    if (!ready) {
      printed.push(chunk.toString("utf8"));
    }

    errors?.(chunk);

    if (LOG_LEVEL !== undefined) {
      process.stderr.write(chunk);
    }
  });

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

  // Asked to stop by closing its input, which works on every platform, unlike a signal on Windows; asked again by a signal if it hasn't in five seconds, when it takes a second or two at most; and killed if that doesn't, since it answers a signal by the same shutdown, which is what hung.
  starting.defer(async () => {
    stopping = true;
    child.stdin?.end();

    const timeout = setTimeout(() => {
      child.kill();
    }, 5000);
    const kill = setTimeout(() => {
      child.kill("SIGKILL");
    }, 6000);

    await exited;
    clearTimeout(timeout);
    clearTimeout(kill);
  });

  await new Promise<void>((resolve, reject) => {
    // Read to the end, not just to the ready line: a pipe nobody reads fills up and stops the PDS mid-write.
    const lines = createInterface({ input: child.stdout ?? process.stdin });
    const seconds = readyMs / 1000;
    const timer = setTimeout(() => {
      reject(
        new Error(
          `The reference PDS wasn't ready after ${String(seconds)} second${seconds === 1 ? "" : "s"}, and was stopped. It printed:\n${printed.join("")}`
        )
      );
    }, readyMs);

    lines.on("line", (line) => {
      if (!ready && saysReady(line)) {
        ready = true;
        clearTimeout(timer);
        resolve();

        return;
      }

      if (!ready) {
        printed.push(`${line}\n`);
      }

      report?.({ kind: "output", data: { stream: "stdout", line } });

      if (LOG_LEVEL !== undefined) {
        process.stderr.write(`${line}\n`);
      }
    });
    child.once("exit", (code) => {
      if (!ready) {
        clearTimeout(timer);
        reject(
          new Error(
            `The reference PDS stopped before it was ready (exit ${String(code)}):\n${printed.join("")}`
          )
        );
      }
    });
  });

  // Ready: stopping it is the engine's to do now.
  const stop = starting.move();
  const dispose = once(async () => stop.disposeAsync());

  return {
    runtime: `http://${at.host}:${String(port)}`,
    fetch: async (request) => forward(request, at),
    async upgrade(url) {
      const { pathname, search } = new URL(url);
      const socket = new WebSocket(
        `ws://${at.host}:${String(port)}${pathname}${search}`
      );

      await new Promise<void>((resolve, reject) => {
        socket.once("open", () => {
          resolve();
        });
        socket.once("error", reject);
      });

      return socket;
    },
    dispose
  };
};
