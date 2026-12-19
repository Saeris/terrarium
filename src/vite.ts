import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { styleText } from "node:util";
import {
  PLUGIN_NAME,
  provision,
  type TerrariumConfig,
  type TerrariumPlugin
} from "./config";
import type { Interception } from "./intercept";
import type { Server } from "./server";

export type {
  AccountConfig,
  GroupConfig,
  TerrariumConfig,
  TerrariumPlugin
} from "./config";

/**
 * Terrarium as a Vite plugin: `vite dev` brings the sandbox up with the accounts and records its options name, and points the dev server's own process at it, so the app's server code (SSR, API routes, server functions) reaches it at the network's own addresses. Server code that runs in a Worker, under `@cloudflare/vite-plugin`, is pointed at it too (`./worker`). With `app`, the dev server goes inside the sandbox at that host too, where PDSes reach an OAuth client. Any browser signs in at the dev server's own address (`./outside`). A sandbox already running is used and left running; one the dev server started stops with it. The CLI's `start` and `run` read the same options from `vite.config.ts`.
 *
 *     export default defineConfig({
 *       plugins: [
 *         terrarium({
 *           accounts: {
 *             alice: {},
 *             venue: { handle: "venue.example.dev", records: (venue) => menu(venue.did) }
 *           }
 *         })
 *       ]
 *     });
 *
 * It stays out of `vite build`, `vite preview` and the server Vitest makes to run tests.
 */

interface Sandbox {
  readonly url: string;
  readonly started: Server | undefined;
  readonly interception: Interception;
}

// On a restart, Vite makes the new server before closing the old one, so the sandbox lives beside the servers rather than in one.
let current: Promise<Sandbox> | undefined;

/** The module `@cloudflare/vite-plugin` makes a Worker's entry of: it imports the Worker's own. */
const WORKER_ENTRY = "\0virtual:cloudflare/worker-entry";

/** What goes first in that entry: the Worker's `fetch`, pointed at the sandbox before any module of the Worker's can keep hold of it. */
const ENTER = "virtual:terrarium/enter";

/** `./worker`, as a file a Worker's dev environment can load: beside this module, built as it is. */
const WORKER = fileURLToPath(
  new URL(`./worker${extname(import.meta.url)}`, import.meta.url)
).replaceAll("\\", "/");

const open = async (
  {
    accounts: _,
    app: __,
    groups: ___,
    unowned = "network",
    dir = ".terrarium",
    ...options
  }: TerrariumConfig,
  root: string
): Promise<Sandbox> => {
  // Loaded only now: a build reads this plugin too, and needs none of it.
  const [
    { DEFAULT_CONTROL_PORT, isRunning, startServer },
    { DEFAULT_HOST },
    { intercept }
  ] = await Promise.all([
    import("./server"),
    import("./terrarium"),
    import("./intercept")
  ]);
  const url =
    process.env["TERRARIUM_URL"] ??
    `http://${options.host ?? DEFAULT_HOST}:${String(options.port ?? DEFAULT_CONTROL_PORT)}`;
  const started = (await isRunning(url))
    ? undefined
    : await startServer({ ...options, dir: resolve(root, dir) });
  const control = started?.url ?? url;

  try {
    return {
      url: control,
      started,
      interception: await intercept({ control, unowned })
    };
  } catch (error) {
    await started?.close();
    throw error;
  }
};

export const terrarium = (options: TerrariumConfig = {}): TerrariumPlugin => {
  /** The dev server going into the sandbox, once it's listening. */
  let entering: Promise<void> | undefined;

  return {
    name: PLUGIN_NAME,
    apply: (_, { command }) =>
      command === "serve" && process.env["VITEST"] === undefined,
    api: { options },
    // Requests reach the dev server addressed to the app's host, which Vite refuses unless it's allowed.
    config: () =>
      options.app === undefined
        ? undefined
        : { server: { allowedHosts: [options.app] } },
    resolveId: (id) => (id === ENTER ? `\0${ENTER}` : undefined),
    async load(id) {
      if (id !== `\0${ENTER}` || current === undefined) {
        return undefined;
      }

      const { url } = await current;

      return `import { enter } from ${JSON.stringify(WORKER)};\n\nenter(${JSON.stringify({ control: url, unowned: options.unowned ?? "network" })});\n`;
    },
    transform: (code, id) =>
      id === WORKER_ENTRY
        ? { code: `import ${JSON.stringify(ENTER)};\n${code}`, map: null }
        : undefined,
    async configureServer(server) {
      const { app } = options;
      const { httpServer } = server;

      if (app !== undefined && httpServer === null) {
        throw new Error(
          `terrarium: the dev server can't go inside the sandbox at ${app} in middleware mode, where it has no address of its own: add it with \`terrarium apps add ${app} <its address>\` instead.`
        );
      }

      current ??= open(options, server.config.root);

      let sandbox: Sandbox;

      try {
        sandbox = await current;
      } catch (error) {
        current = undefined;
        throw error;
      }

      // Every time, a restart included: the config may have changed.
      const accounts = await provision(
        sandbox.url,
        options.accounts,
        options.groups,
        options.referencePdses
      );

      server.config.logger.info(
        `terrarium: ${sandbox.started ? "started a sandbox" : "using the sandbox"} at ${sandbox.url}${accounts.length > 0 ? `, with ${accounts.map(({ handle }) => handle).join(", ")}` : ""}`,
        { timestamp: true }
      );

      if (httpServer === null) {
        return;
      }

      // Before a framework's middlewares, and Vite's own but for the few it puts ahead of every plugin's, its host check among them.
      const { door, doorstep, faceSets } = await import("./outside");
      const outside = {
        control: sandbox.url,
        app,
        port: (): number | undefined => {
          const address = httpServer.address();

          return typeof address === "object" && address !== null
            ? address.port
            : undefined;
        },
        faces: faceSets()
      };

      // In front of Vite altogether: it refuses a host it doesn't know before any middleware, and takes WebSockets where no middleware sees them.
      doorstep(httpServer, outside);
      server.middlewares.use(door(outside));

      // Who can sign in, and with what, where someone about to is looking: with the dev server's addresses. The sandbox's passwords are nobody's secret.
      if (accounts.length > 0) {
        const print = server.printUrls.bind(server);

        server.printUrls = (): void => {
          print();
          server.config.logger.info(
            `  ${styleText("green", "➜")}  ${styleText("bold", "Sign in")}: ${accounts.map(({ handle, password }) => `${styleText("cyan", handle)} ${styleText("dim", `(password: ${password})`)}`).join(", ")}`
          );
        };
      }

      if (app === undefined) {
        return;
      }

      /** Put the dev server in at the address it's listening on. */
      const enter = async (): Promise<void> => {
        const address = httpServer.address();

        try {
          if (typeof address !== "object" || address === null) {
            throw new Error(`it listens on ${String(address)}, not a port`);
          }

          // Listening on every address, it's on the loopback too.
          const host = ["0.0.0.0", "::"].includes(address.address)
            ? "127.0.0.1"
            : address.address.includes(":")
              ? `[${address.address}]`
              : address.address;
          const added = await fetch(`${sandbox.url}/apps`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              host: app,
              url: `http://${host}:${String(address.port)}`
            })
          });

          if (!added.ok) {
            throw new Error(await added.text());
          }

          server.config.logger.info(
            `terrarium: the dev server is inside the sandbox at https://${app}`,
            { timestamp: true }
          );
        } catch (error) {
          server.config.logger.error(
            `terrarium: the dev server couldn't go inside the sandbox at ${app}: ${error instanceof Error ? error.message : String(error)}`,
            { timestamp: true }
          );
        }
      };

      httpServer.once("listening", () => {
        entering = enter();
      });
    },
    async closeServer({ reason }) {
      // A restart's new server is already using the sandbox.
      if (reason === "restart" || current === undefined) {
        return;
      }

      const closing = current;

      current = undefined;

      const { url, started, interception } = await closing;

      // Out of a sandbox that outlives it, which would send its requests to a dev server that's gone.
      if (entering !== undefined && options.app !== undefined) {
        await entering;
        // A sandbox already gone has nothing to take it out of.
        await fetch(`${url}/apps/${options.app}`, { method: "DELETE" }).catch(
          () => undefined
        );
      }

      interception.close();
      await started?.close();
    }
  };
};
