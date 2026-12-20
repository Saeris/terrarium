import type { AddressInfo } from "node:net";
import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { styleText } from "node:util";
import type { CLIShortcut, ViteDevServer } from "vite";
import {
  PLUGIN_NAME,
  provision,
  type ShareConfig,
  type TerrariumConfig,
  type TerrariumPlugin
} from "./config";
import type { Interception } from "./intercept";
import type { FaceSets } from "./outside";
import type { Server } from "./server";
import type { Invitation, Share, ShareEvent, Viewer } from "./share";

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

/** The faces the dev server's door answers at beside its own: beside the servers too, so a share outlives a restart, which keeps the port its tunnels reach. */
let outer: FaceSets | undefined;

/** The dev server a share is of: the latest made. */
let latest: ViteDevServer | undefined;

/** The share open now, if one is, and its app's address once it's open. */
let shared: Share | undefined;
let sharedAt: string | undefined;

/** Whether a share is being started, before there's a share to show for it. */
let starting = false;

/** Whether the terminal has the share's shortcuts, which a knock says to press: Vite binds them only for a terminal a person is at. */
let pressable = false;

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

/** Where the dev server listening at `address` is reached on this machine: listening on every address, it's on the loopback too. */
const loopback = ({ address }: AddressInfo): string =>
  ["0.0.0.0", "::"].includes(address)
    ? "127.0.0.1"
    : address.includes(":")
      ? `[${address}]`
      : address;

const say = (message: string): void => {
  latest?.config.logger.info(`terrarium: ${message}`, { timestamp: true });
};

/** An invitation, beside the dev server's addresses: the one secret of the share's ever printed, since it's for the developer to give out. */
const announce = ({ url, uses, expires }: Invitation): void => {
  const good =
    uses === Infinity
      ? "for anyone you admit"
      : uses === 1
        ? "once"
        : `${String(uses)} times`;
  const until =
    expires === Infinity
      ? "while the share is open"
      : `until ${new Date(expires).toLocaleTimeString()}`;

  latest?.config.logger.info(
    `  ${styleText("green", "➜")}  ${styleText("bold", "Shared")}: ${styleText("cyan", url)} ${styleText("dim", `(an invitation, good ${good}, ${until}: whoever you let in reaches the whole sandbox, and the project's source)`)}`
  );
};

/** Who `viewer` is, as the developer is told: their id, and the name they typed, if they gave one, which nothing checks. */
const who = ({ id, identity }: Viewer): string =>
  `viewer ${String(id)}${identity.kind === "named" ? ` ("${identity.name}", as they typed it: not checked)` : " (anonymous)"}`;

/** What a share tells of itself, said where the developer is looking. Never a cookie or a pass. */
const tell = (event: ShareEvent): void => {
  switch (event.type) {
    case "opened": {
      sharedAt = event.app;

      return;
    }
    case "closed": {
      sharedAt = undefined;
      say(
        "the share is closed: its tunnels are gone, and everyone it let in with them."
      );

      return;
    }
    case "knocking": {
      const { id, userAgent, from } = event.viewer;

      say(
        `${who(event.viewer)} knocked on the share: ${userAgent ?? "a browser that didn't say what it is"}, from ${from ?? "an address the tunnel didn't give"} (as reported by the tunnel). ${pressable ? "Press a + enter to admit them, or d + enter to deny them." : `Admit or deny them through the plugin's api: share.current.admit(${String(id)}), or .deny(${String(id)}).`}`
      );

      return;
    }
    case "admitted": {
      say(
        `${who(event.viewer)} is in, until ${new Date(event.viewer.expires).toLocaleTimeString()}.`
      );

      return;
    }
    case "denied": {
      say(`${who(event.viewer)} was turned away.`);

      return;
    }
    case "revoked": {
      say(`${who(event.viewer)} was let go.`);

      return;
    }
    case "expired": {
      say(`${who(event.viewer)}'s time is up.`);

      return;
    }
    default: {
      // Every kind of event is told above.
      event satisfies never;
    }
  }
};

/** Share the dev server through cloudflared, and print an invitation. */
const startSharing = async (config: ShareConfig = {}): Promise<Share> => {
  const address = latest?.httpServer?.address();

  if (shared !== undefined || starting) {
    throw new Error(
      "terrarium: the dev server is shared already: stop that share first."
    );
  }

  if (outer === undefined || typeof address !== "object" || address === null) {
    throw new Error(
      "terrarium: the dev server can be shared only once it's listening on a port."
    );
  }

  const sets = outer;

  starting = true;

  try {
    const [{ share }, { through }, { cloudflared }] = await Promise.all([
      import("./share"),
      import("./transport"),
      import("./cloudflared")
    ]);
    const target = `http://${loopback(address)}:${String(address.port)}`;
    const opening = share({
      sets,
      faces: async () =>
        through(cloudflared({ command: config.cloudflared }), target),
      ...(config.approval !== undefined && { approval: config.approval }),
      ...(config.sessionExpiresIn !== undefined && {
        sessionExpiresIn: config.sessionExpiresIn
      }),
      on: tell
    });

    shared = opening;
    say(`opening a tunnel to ${target} to share the dev server…`);

    try {
      await opening.open();
      announce(opening.invite(config.invite));
    } catch (error) {
      shared = undefined;
      await opening.close();
      throw error;
    }

    return opening;
  } finally {
    starting = false;
  }
};

const stopSharing = async (): Promise<void> => {
  const closing = shared;

  shared = undefined;
  await closing?.close();
};

/** Whoever has been knocking on the share longest. */
const firstKnocking = (): Viewer | undefined =>
  shared?.viewers().find(({ state }) => state === "knocking");

/** The share's shortcuts, beside Vite's own in the terminal. What goes wrong is said there, not thrown at a terminal that can't catch it. */
const shortcutsFor = (
  config: ShareConfig
): Array<CLIShortcut<ViteDevServer>> => {
  const shortcuts: Array<{
    readonly key: string;
    readonly description: string;
    readonly run: () => unknown;
  }> = [
    {
      key: "s",
      description: "share the dev server through a tunnel, or stop sharing it",
      run: async () =>
        shared === undefined ? startSharing(config) : stopSharing()
    },
    {
      key: "i",
      description: "invite someone else to the share",
      run: () => {
        if (shared === undefined) {
          say("nothing is shared: press s + enter to share the dev server.");
        } else {
          announce(shared.invite(config.invite));
        }
      }
    },
    {
      key: "a",
      description: "admit whoever knocked on the share first",
      run: () => {
        const viewer = firstKnocking();

        if (viewer === undefined) {
          say("nobody is knocking on the share.");
        } else {
          shared?.admit(viewer.id);
        }
      }
    },
    {
      key: "d",
      description: "deny whoever knocked on the share first",
      run: () => {
        const viewer = firstKnocking();

        if (viewer === undefined) {
          say("nobody is knocking on the share.");
        } else {
          shared?.deny(viewer.id);
        }
      }
    }
  ];

  return shortcuts.map(({ key, description, run }) => ({
    key,
    description,
    action: async (server) => {
      try {
        await run();
      } catch (error) {
        server.config.logger.error(
          error instanceof Error ? error.message : String(error),
          { timestamp: true }
        );
      }
    }
  }));
};

export const terrarium = (options: TerrariumConfig = {}): TerrariumPlugin => {
  /** The dev server going into the sandbox, once it's listening. */
  let entering: Promise<void> | undefined;
  const sharing = typeof options.share === "object" ? options.share : {};

  return {
    name: PLUGIN_NAME,
    apply: (_, { command }) =>
      command === "serve" && process.env["VITEST"] === undefined,
    api: {
      options,
      share: {
        get current() {
          return shared;
        },
        start: async (config = sharing) => startSharing(config),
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
        faces: (outer ??= faceSets())
      };

      // In front of Vite altogether: it refuses a host it doesn't know before any middleware, and takes WebSockets where no middleware sees them.
      doorstep(httpServer, outside);
      server.middlewares.use(door(outside));
      latest = server;

      const print = server.printUrls.bind(server);

      server.printUrls = (): void => {
        print();

        // Who can sign in, and with what, where someone about to is looking: with the dev server's addresses. The sandbox's passwords are nobody's secret.
        if (accounts.length > 0) {
          server.config.logger.info(
            `  ${styleText("green", "➜")}  ${styleText("bold", "Sign in")}: ${accounts.map(({ handle, password }) => `${styleText("cyan", handle)} ${styleText("dim", `(password: ${password})`)}`).join(", ")}`
          );
        }

        if (sharedAt !== undefined) {
          server.config.logger.info(
            `  ${styleText("green", "➜")}  ${styleText("bold", "Shared")}: at ${styleText("cyan", sharedAt)} ${styleText("dim", "(by invitation only)")}`
          );
        }
      };

      // The share's shortcuts go wherever Vite's go: into a terminal a person is at, when the CLI binds them, and nowhere for a dev server made by code.
      const bind = server.bindCLIShortcuts.bind(server);

      server.bindCLIShortcuts = (bound): void => {
        pressable = process.stdin.isTTY && (process.env["CI"] ?? "") === "";
        bind({
          ...bound,
          customShortcuts: [
            ...(bound?.customShortcuts ?? []),
            ...shortcutsFor(sharing)
          ]
        });
      };

      // Once, by the first server: a restart keeps the share, as it keeps the port.
      if (options.share !== undefined && options.share !== false) {
        httpServer.once("listening", () => {
          if (shared !== undefined) {
            return;
          }

          void (async (): Promise<void> => {
            try {
              await startSharing(sharing);
            } catch (error) {
              server.config.logger.error(
                error instanceof Error ? error.message : String(error),
                { timestamp: true }
              );
            }
          })();
        });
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
      // A restart's new server keeps the share, and is already using the sandbox.
      if (reason !== "restart") {
        await stopSharing();
      }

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
