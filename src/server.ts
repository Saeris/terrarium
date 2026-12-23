import { join } from "node:path";
import type { WebSocket } from "ws";
import { createApps, type Apps } from "./apps";
import { control, healthOf } from "./control";
import { accept, SUBSCRIBE } from "./jetstream-socket";
import { refusal, SUBSCRIBE_EVENTS } from "./jetstream-v2";
import { freePort } from "./free-port";
import type { Unowned } from "./hosts";
import { once } from "./lifetime";
import type { Proxy } from "./proxy";
import {
  createTerrarium,
  DEFAULT_HOST,
  DEFAULT_PORTS,
  type Terrarium,
  type TerrariumOptions
} from "./terrarium";

/**
 * Terrarium as a running server, for anything outside this process: the CLI, a browser, an app under development, a device on the LAN. Every PDS answers on its own port; the PLC directory and the control API on theirs.
 */

export const DEFAULT_CONTROL_PORT = 2580;

/** Where the rest of a sandbox is, relative to the control API's port, unless it's said: so by default at `DEFAULT_PORTS` and 2586, and two sandboxes on one machine, each given a port, don't both reach for the same ones. The proxy is where browsers on the LAN reach it, which `terrarium browser` asks the control API for. */
const OFFSETS = {
  plc: DEFAULT_PORTS.plc - DEFAULT_CONTROL_PORT,
  jetstream: DEFAULT_PORTS.jetstream - DEFAULT_CONTROL_PORT,
  pds: DEFAULT_PORTS.pds - DEFAULT_CONTROL_PORT,
  proxy: 6
} as const;

export interface ServerOptions {
  readonly dir?: string;
  readonly host?: string;
  /** The control API's port, or 0 for any free one. */
  readonly port?: number;
  /** The rest, each a port or 0 for any free one: when they're left out, they follow `port`, two, four, six and twenty above it, or are free ones too when it's 0. */
  readonly ports?: {
    readonly plc: number;
    readonly jetstream: number;
    readonly pds: number;
    /** The proxy for browsers (six above the control API's port when it's left out: 2586). */
    readonly proxy?: number;
  };
  /** A group host, for Atmosphere Groups: how to start it. Or several, each with a `name` of its own. */
  readonly groupHost?: TerrariumOptions["groupHost"];
  /** What the proxy does with a request for anywhere the sandbox doesn't own: send it there (`"network"`, the default) or refuse it (`"refuse"`), whoever is using it, browsers included. */
  readonly unowned?: Unowned | undefined;
}

export interface Server extends AsyncDisposable {
  /** The control API. */
  readonly url: string;
  /** The PLC directory on a local port, for clients nothing intercepts. Intercepted clients use `https://plc.directory`. */
  readonly plcUrl: string;
  /** Jetstream on a local port, for clients nothing intercepts. Intercepted clients use Bluesky's own Jetstream addresses. */
  readonly jetstreamUrl: string;
  /** The proxy for browsers, with what Chrome needs to trust its certificates. */
  readonly proxy: Pick<Proxy, "url" | "spki" | "ca" | "unowned">;
  /** Apps running elsewhere on the LAN, put inside the sandbox. */
  readonly apps: Apps;
  readonly terrarium: Terrarium;
  /** Close every port and dispose of the sandbox, as the end of an `await using` scope does. Closing again waits on the first. Not something to wait for on Ctrl+C while a Cirrus account is running: Miniflare ends the process itself on SIGINT, SIGTERM and SIGHUP, as `Terrarium.dispose` says. */
  close(): Promise<void>;
}

/** Where a sandbox with these options has its control API. */
export const controlAt = ({
  host = DEFAULT_HOST,
  port = DEFAULT_CONTROL_PORT
}: Pick<ServerOptions, "host" | "port">): string =>
  `http://${host}:${String(port)}`;

/** Where the control API of the sandbox a Vite config describes is: `TERRARIUM_URL`, or the `host` and `port` it would start on. */
export const controlUrl = (
  options: Pick<ServerOptions, "host" | "port">
): string => process.env["TERRARIUM_URL"] ?? controlAt(options);

/** Whether a sandbox's control API answers at `url`: not merely something, and not in its own time. */
export const isRunning = async (url: string): Promise<boolean> => {
  try {
    await healthOf(url);

    return true;
  } catch {
    return false;
  }
};

/** Whether this is a CI job, as GitHub and the rest say with `CI=true`. */
export const inCi = (): boolean =>
  !["", "0", "false"].includes((process.env["CI"] ?? "").toLowerCase());

const FREE_PORTS = { plc: 0, jetstream: 0, pds: 0, proxy: 0 } as const;

/** Where everything but the control API goes, for one at `port`. */
const portsBeside = (
  port: number
): Required<NonNullable<ServerOptions["ports"]>> =>
  port === 0
    ? FREE_PORTS
    : {
        plc: port + OFFSETS.plc,
        jetstream: port + OFFSETS.jetstream,
        pds: port + OFFSETS.pds,
        proxy: port + OFFSETS.proxy
      };

/** The same sandbox, on free ports whatever its options say. */
export const onFreePorts = <Options extends ServerOptions>(
  options: Options
): Options => ({ ...options, port: 0, ports: FREE_PORTS });

/** Where the process keeps that its dev servers use no sandbox but their own: on `globalThis`, since Vite may give a config a copy of this module. */
const ISOLATED = Symbol.for("@saeris/terrarium/isolated/1");

/** Have the Vite plugin start a sandbox of its own on free ports in this process, rather than use one that's already running. */
export const isolate = (): void => {
  Reflect.set(globalThis, ISOLATED, true);
};

export const isIsolated = (): boolean =>
  Reflect.get(globalThis, ISOLATED) === true;

export const startServer = async ({
  dir,
  host = DEFAULT_HOST,
  port = DEFAULT_CONTROL_PORT,
  ports = portsBeside(port),
  groupHost,
  unowned = "network"
}: ServerOptions = {}): Promise<Server> => {
  // Loaded here, not where the package is imported: the proxy's certificates (node-forge) and the listeners' sockets (ws) are a server's alone.
  const [{ startProxy }, { serve }] = await Promise.all([
    import("./proxy"),
    import("./serve")
  ]);
  // Found free before anything starts, since the sandbox is made knowing where they are. The control API and the proxy, which nothing has to know beforehand, get theirs as they bind it.
  const [plcPort, jetstreamPort] = [
    ports.plc === 0 ? await freePort() : ports.plc,
    ports.jetstream === 0 ? await freePort() : ports.jetstream
  ];
  // Everything started is let go, last first, if what comes after it can't start: a port something else holds, say.
  await using starting = new AsyncDisposableStack();
  const terrarium = starting.use(
    await createTerrarium({
      ...(dir !== undefined && { dir }),
      groupHost,
      host,
      ports: { plc: plcPort, jetstream: jetstreamPort, pds: ports.pds },
      listen: true
    })
  );
  const apps = await createApps(terrarium, {
    file: dir === undefined ? undefined : join(dir, "apps.json")
  });
  /** A WebSocket to Jetstream, on its own port or through the proxy. */
  const subscribe = (url: URL, socket: WebSocket): void => {
    const connection = accept(terrarium.jetstream, url, {
      send(frame) {
        socket.send(frame);
      },
      close(code, reason) {
        socket.close(code, reason);
      }
    });

    if (!connection) {
      socket.close(
        1008,
        `Jetstream subscribes at ${SUBSCRIBE} or ${SUBSCRIBE_EVENTS}.`
      );

      return;
    }

    socket.on("message", () => {
      connection.receive();
    });
    socket.on("close", () => {
      connection.close();
    });
  };
  const proxy = starting.use(
    await startProxy(terrarium, {
      host,
      port: ports.proxy ?? portsBeside(port).proxy,
      file: dir === undefined ? undefined : join(dir, "proxy.json"),
      upgrade: subscribe,
      apps,
      unowned
    })
  );
  const api = starting.use(
    await serve(control(terrarium, { host, apps, proxy }), { host, port })
  );
  // Whatever host a client used, it's the PLC directory it asked for.
  const plc = starting.use(
    await serve(
      async (request) => {
        const { pathname, search } = new URL(request.url);

        return terrarium.fetch(
          new Request(`${terrarium.plcUrl}${pathname}${search}`, request),
          { from: "local" }
        );
      },
      { host, port: plcPort }
    )
  );
  const jetstream = starting.use(
    await serve(
      async (request) => terrarium.fetch(request, { from: "local" }),
      {
        host,
        port: jetstreamPort,
        upgrade: subscribe,
        refuses: (url) => refusal(terrarium.jetstream, url) !== undefined
      }
    )
  );
  // All started: the server owns them now, and closes them, its listeners first and the sandbox last.
  const owned = starting.move();
  const close = once(async () => owned.disposeAsync());

  return {
    url: api.url,
    plcUrl: plc.url,
    jetstreamUrl: `${jetstream.url.replace(/^http/u, "ws")}/subscribe`,
    proxy,
    apps,
    terrarium,
    close,
    [Symbol.asyncDispose]: close
  };
};

/** The sandbox something uses: one it `started`, which is its own to close, or one it `adopted`, which is whoever started it's. */
export type Entered =
  | { readonly kind: "started"; readonly url: string; readonly server: Server }
  | { readonly kind: "adopted"; readonly url: string };

/** Use the sandbox at `url`, if there is one, or start one. Without a `url`, always start one. */
export const enter = async (
  url: string | undefined,
  options: ServerOptions
): Promise<Entered> => {
  if (url !== undefined && (await isRunning(url))) {
    return { kind: "adopted", url };
  }

  const server = await startServer(options);

  return { kind: "started", url: server.url, server };
};
