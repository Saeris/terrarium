import type { AddressInfo } from "node:net";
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
import { inert } from "./inert";
import type { Inside } from "./outside";
import type { Server } from "./server";
import {
  bindShortcuts,
  closeWith,
  current as shared,
  made,
  replaceInvitation,
  restarting,
  sharedAt,
  shareOnce,
  startSharing,
  stopSharing,
  type Host
} from "./sharing";

export type {
  AccountConfig,
  GroupConfig,
  ShareConfig,
  Sharing,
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
    share: ____,
    unowned = "network",
    dir = ".terrarium",
    ...options
  }: TerrariumConfig,
  root: string
): Promise<Sandbox> => {
  // Loaded only now: a build reads this plugin too, and needs none of it.
  const [{ controlUrl, enter, isIsolated, onFreePorts }, { intercept }] =
    await Promise.all([import("./server"), import("./intercept")]);
  const own = { ...options, dir: resolve(root, dir) };
  const entered = isIsolated()
    ? await enter(undefined, onFreePorts(own))
    : await enter(controlUrl(options), own);
  const { url: control } = entered;
  const started = entered.kind === "started" ? entered.server : undefined;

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

/** Where the dev server listening at `address` is reached on this machine: listening on every address, it's on the loopback too. */
const loopback = ({ address }: AddressInfo): string =>
  ["0.0.0.0", "::"].includes(address)
    ? "127.0.0.1"
    : address.includes(":")
      ? `[${address}]`
      : address;

/** What a page may ask of Vite over its WebSocket that's done to the developer's side of it rather than the page's: printing to the terminal, and running a module as the dev server's own code would. */
const ACTS_HERE: ReadonlySet<unknown> = new Set([
  "vite:forward-console",
  "vite:invoke"
]);

const actsHere = (message: unknown): boolean => {
  try {
    const said: unknown = JSON.parse(String(message));

    return (
      typeof said === "object" &&
      said !== null &&
      "event" in said &&
      ACTS_HERE.has(said.event)
    );
  } catch {
    return false;
  }
};

export const terrarium = (options: TerrariumConfig = {}): TerrariumPlugin => {
  /** The dev server going into the sandbox, once it's listening. */
  let entering: Promise<void> | undefined;
  /** This plugin, as the share knows it by. */
  const plugin = {};
  const sharing = typeof options.share === "object" ? options.share : {};
  const wanted =
    options.share === undefined || options.share === false
      ? undefined
      : sharing;
  /** The dev server made last with this plugin. */
  let hosting: Host | undefined;

  return {
    name: PLUGIN_NAME,
    apply: (_, { command }) =>
      command === "serve" && process.env["VITEST"] === undefined,
    api: {
      options,
      entered: async () => entering,
      control: async () => (await current)?.url,
      share: {
        get current() {
          return shared();
        },
        start: async (config = sharing) => startSharing(hosting, config),
        replaceInvitation,
        stop: stopSharing
      }
    },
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
        hosting = { plugin, server, inside: undefined, pdses: [], wanted };
        made(hosting);

        if (wanted !== undefined) {
          server.config.logger.error(
            "terrarium: the dev server can't be shared in middleware mode, where it has no port of its own.",
            { timestamp: true }
          );
        }

        return;
      }

      // Before a framework's middlewares, and Vite's own but for the few it puts ahead of every plugin's, its host check among them.
      const { door, hasArrived } = await import("./outside");
      const outside = {
        control: sandbox.url,
        app,
        port: (): number | undefined => {
          const address = httpServer.address();

          return typeof address === "object" && address !== null
            ? address.port
            : undefined;
        }
      };

      server.middlewares.use(door(outside));

      const inside: Inside = { ...outside, server: httpServer };

      hosting = {
        plugin,
        server,
        inside,
        pdses: accounts.map(({ endpoint }) => new URL(endpoint).hostname),
        wanted
      };
      made(hosting);

      // The one way to know a restart of this dev server from the making of another, and what came of it.
      const restart = server.restart.bind(server);

      server.restart = async (force): Promise<void> =>
        restarting(plugin, async () => restart(force));

      // Vite can't tell a viewer from the developer, and does what either asks.
      server.ws.on("connection", (socket, request) => {
        if (!hasArrived(request)) {
          return;
        }

        const emit = socket.emit.bind(socket);

        Object.defineProperty(socket, "emit", {
          value: (event: string, ...args: unknown[]): boolean =>
            event === "message" && actsHere(args[0])
              ? true
              : Reflect.apply(emit, undefined, [event, ...args])
        });
      });

      const print = server.printUrls.bind(server);

      server.printUrls = (): void => {
        print();

        // Who can sign in, and with what, where someone about to is looking: with the dev server's addresses. The sandbox's passwords are nobody's secret.
        if (accounts.length > 0) {
          server.config.logger.info(
            `  ${styleText("green", "➜")}  ${styleText("bold", "Sign in")}: ${accounts.map(({ handle, password }) => `${styleText("cyan", handle)} ${styleText("dim", `(password: ${password})`)}`).join(", ")}`
          );
        }

        const at = sharedAt();

        if (at !== undefined) {
          server.config.logger.info(
            `  ${styleText("green", "➜")}  ${styleText("bold", "Shared")}: at ${styleText("cyan", at)} ${styleText("dim", "(by invitation only)")}`
          );
        }
      };

      // Where the option isn't given, nothing about sharing shows, though it's always there from the plugin's `api`.
      if (options.share !== undefined) {
        bindShortcuts(server);
      }

      if (wanted !== undefined) {
        // A job has nobody at it to admit anyone, and a config that shares for its developer is run there as it is: a public address is the last thing it should open unasked.
        if ((process.env["CI"] ?? "") === "") {
          const own = hosting;

          httpServer.once("listening", () => {
            void shareOnce(own, sharing);
          });
        } else {
          server.config.logger.warn(
            "terrarium: not sharing the dev server, since `CI` is set: a job has nobody to admit anyone, and shouldn't open a public address because a config written for a developer says to. Call the plugin's `api.share.start()` to share it all the same.",
            { timestamp: true }
          );
        }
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

          const host = loopback(address);
          const added = await fetch(`${sandbox.url}/apps`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              host: app,
              url: `http://${host}:${String(address.port)}`
            })
          });

          if (!added.ok) {
            throw new Error(inert(await added.text()));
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
      await closeWith(plugin, reason === "restart");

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
