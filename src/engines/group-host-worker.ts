import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  convertV4MiniflareOptions,
  Miniflare,
  type WebSocket as WorkerWebSocket
} from "miniflare";
import * as v from "valibot";
import type { WebSocket } from "ws";
import { responseFromWorker, toWorker } from "../bridge";
import { reporter, workerdLogs } from "../events";
import { checked, makePrivate, PRIVATE_FILE, readJson } from "../files";
import { newKey } from "../keys";
import { outbound } from "../miniflare";
import type { Terrarium } from "../terrarium";
import { miniflareReady, seconds } from "./ready";
import { keptIn, temporaryDirectory } from "../temporary";

/**
 * A group host that is a Cloudflare Worker, run under Miniflare on the real `workerd`, as each Cirrus account is: from its built bundle and the bindings it declares, with its Durable Objects (SQLite-backed) and R2 buckets kept in the sandbox's state directory, secrets Terrarium makes for it once and keeps beside them, and the sandbox as its whole network.
 */

/** A Worker group host, as its bundle and bindings describe it: what its `wrangler.jsonc` or `cloudflare.config.ts` says of it, for a bundle already built. */
export interface GroupHostWorker {
  /** The bundle's entry module, as `wrangler deploy --dry-run --outdir <dir>` writes it: `<dir>/index.js`. `cf build` puts it in the project's `.cloudflare/output/v1/workers/default/bundle/`. Modules it imports are found beside it. */
  readonly script: string;
  /** Its `compatibility_date`. */
  readonly compatibilityDate: string;
  /** Its `compatibility_flags`, such as `nodejs_compat`. */
  readonly compatibilityFlags?: readonly string[] | undefined;
  /** Its Durable Objects: each binding's name, and the class the bundle exports for it, as `{ GROUP: "GroupDO" }`. Each is SQLite-backed. */
  readonly durableObjects?: Readonly<Record<string, string>> | undefined;
  /** Its R2 buckets, by their bindings' names. */
  readonly r2Buckets?: readonly string[] | undefined;
  /** The names of the secrets it's given, each a secp256k1 private key as 64 hex digits (32 random bytes, so good for any key a host signs or MACs with): made when the sandbox first starts it, and kept with the sandbox's state, so a restart keeps the host's identity. */
  readonly secrets?: readonly string[] | undefined;
  /** Its own variables, as its `wrangler.jsonc`'s `vars` or its `cloudflare.config.ts`'s `env` gives them, such as `GROUP_FOUNDERS`: over the sandbox's settings for it, but never where Terrarium puts it and what it reaches (`PUBLIC_URL`, `PLC_URL`, `HANDLE_DOMAIN`, `CONSOLE_URL`), nor one of its `secrets`, which it refuses to start with. */
  readonly vars?: Readonly<Record<string, string>> | undefined;
}

export interface WorkerHostOptions {
  readonly worker: GroupHostWorker;
  /** Terrarium's settings for it, beneath the Worker's own `vars`. */
  readonly vars: Readonly<Record<string, string>>;
  /** The port it answers on at `127.0.0.1`, where its console reaches it. A free one when left out. */
  readonly port?: number | undefined;
  /** Where its storage and secrets are kept. In memory, and new each start, when left out. */
  readonly dir?: string | undefined;
  /** What the sandbox's event log calls it: `host:groups`. */
  readonly component: string;
  /** What an error calls it. */
  readonly what: string;
  /** How long it has to be ready before its start is given up on. */
  readonly readyMs: number;
}

/** The host as the sandbox runs it. */
export interface StartedHost {
  /** Where it answers on this machine, for its console. */
  readonly origin: string;
  fetch(request: Request): Promise<Response>;
  upgrade(
    url: string,
    hear?: (socket: WebSocket | WorkerWebSocket) => void
  ): Promise<WebSocket | WorkerWebSocket>;
  /** Settled if its process ends on its own, with how. */
  readonly died?: Promise<string> | undefined;
  dispose(): Promise<void>;
}

const secretsSchema = v.record(v.string(), v.string());

/** The secrets `names`, from `file` if it has them, made and written there if not. */
const secretsFor = async (
  names: readonly string[],
  file: string | undefined
): Promise<Record<string, string>> => {
  const kept =
    file === undefined
      ? {}
      : checked(file, secretsSchema, (await readJson(file)) ?? {});

  if (file !== undefined) {
    await makePrivate(file);
  }

  const missing = names.filter((name) => kept[name] === undefined);

  for (const name of missing) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- a few keys, once.
    kept[name] = await newKey();
  }

  if (file !== undefined && missing.length > 0) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(kept, null, 2), {
      mode: PRIVATE_FILE
    });
  }

  return Object.fromEntries(names.map((name) => [name, kept[name] ?? ""]));
};

export const startWorkerHost = async (
  terrarium: Terrarium,
  {
    worker: {
      script,
      compatibilityDate,
      compatibilityFlags = [],
      durableObjects = {},
      r2Buckets = [],
      secrets = [],
      vars: own = {}
    },
    vars,
    port,
    dir,
    component,
    what,
    readyMs
  }: WorkerHostOptions
): Promise<StartedHost> => {
  const entry = resolve(script);

  if (!existsSync(entry)) {
    throw new Error(
      `The group host's Worker isn't built: ${entry} is missing. Build it (\`wrangler deploy --dry-run --outdir <dir>\`, or \`cf build\`, which puts it in .cloudflare/output/v1/workers/default/bundle/) and name its entry module.`
    );
  }

  // Written in Miniflare 4's shape, which Miniflare 5 still converts, as Cirrus's are.
  const options = convertV4MiniflareOptions({
    modules: true,
    scriptPath: entry,
    // Module names are relative to this: left to the working directory, a bundle outside it gets a `../` name that workerd refuses.
    modulesRoot: dirname(entry),
    compatibilityDate,
    compatibilityFlags: [...compatibilityFlags],
    durableObjects: Object.fromEntries(
      Object.entries(durableObjects).map(([binding, className]) => [
        binding,
        { className, useSQLite: true }
      ])
    ),
    r2Buckets: [...r2Buckets],
    bindings: {
      ...vars,
      ...own,
      ...(await secretsFor(
        secrets,
        dir === undefined ? undefined : join(dir, "secrets.json")
      ))
    },
    ...(dir !== undefined && { resourcePersistencePath: dir }),
    // Miniflare's own fixed `request.cf`, rather than one it asks Cloudflare for.
    cf: false,
    host: "127.0.0.1",
    ...(port !== undefined && { port }),
    // Everything it asks of anyone, from the sandbox, and nothing from anywhere else.
    outboundService: outbound(terrarium, {
      unowned: "refuse",
      from: component
    }),
    handleStructuredLogs: workerdLogs(reporter(terrarium.events, component))
  });
  // Miniflare's own directory, removed if it isn't ready in the end.
  await using starting = new AsyncDisposableStack();
  const { path } = starting.use(await temporaryDirectory());
  const miniflare = keptIn(path, () => new Miniflare(options));

  const { origin } = await miniflareReady(
    miniflare,
    readyMs,
    () =>
      `${what}, the Worker ${entry}, wasn't ready after ${seconds(readyMs)}. What it printed is in the sandbox's event log.`
  );

  // Ready: what's left to let go of is this host's now.
  const kept = starting.move();

  return {
    origin,
    async fetch(request) {
      return responseFromWorker(
        await miniflare.dispatchFetch(await toWorker(request))
      );
    },
    async upgrade(url, hear) {
      const response = await miniflare.dispatchFetch(url, {
        headers: { upgrade: "websocket" }
      });

      if (!response.webSocket) {
        throw new Error(
          `${url} answered ${String(response.status)}, not a WebSocket.`
        );
      }

      // What the host said before now is delivered as it's accepted.
      hear?.(response.webSocket);
      response.webSocket.accept();

      return response.webSocket;
    },
    async dispose() {
      await miniflare.dispose();
      await kept.disposeAsync();
    }
  };
};
