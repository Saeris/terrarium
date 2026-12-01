import { resolve } from "node:path";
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
 * Terrarium as a Vite plugin: `vite dev` brings the sandbox up with the accounts and records its options name, and points the dev server's own process at it, so the app's server code (SSR, API routes, server functions) reaches it at the network's own addresses. With `app`, the dev server goes inside the sandbox at that host too, where PDSes reach an OAuth client. A sandbox already running is used and left running; one the dev server started stops with it. The CLI's `start` and `run` read the same options from `vite.config.ts`.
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
        options.groups
      );

      server.config.logger.info(
        `terrarium: ${sandbox.started ? "started a sandbox" : "using the sandbox"} at ${sandbox.url}${accounts.length > 0 ? `, with ${accounts.map(({ handle }) => handle).join(", ")}` : ""}`,
        { timestamp: true }
      );

      if (app === undefined || httpServer === null) {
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
