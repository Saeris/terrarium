import { join } from "node:path";
import type { WebSocket } from "ws";
import { createApps, type Apps } from "./apps";
import { control } from "./control";
import { accept, SUBSCRIBE } from "./jetstream-socket";
import { refusal, SUBSCRIBE_EVENTS } from "./jetstream-v2";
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

/** Where browsers on the LAN reach the sandbox, relative to the control API's port (2586 by default), so two sandboxes on one machine don't both reach for the same one. `terrarium browser` asks the control API which it is. */
const PROXY_OFFSET = 6;

export interface ServerOptions {
  readonly dir?: string;
  readonly host?: string;
  readonly port?: number;
  readonly ports?: {
    readonly plc: number;
    readonly jetstream: number;
    readonly pds: number;
    /** The proxy for browsers (default six above the control API's port: 2586). */
    readonly proxy?: number;
  };
  /** A group host, for Atmosphere Groups: how to start it. Or several, each with a `name` of its own. */
  readonly groupHost?: TerrariumOptions["groupHost"];
}

export interface Server extends AsyncDisposable {
  /** The control API. */
  readonly url: string;
  /** The PLC directory on a local port, for clients nothing intercepts. Intercepted clients use `https://plc.directory`. */
  readonly plcUrl: string;
  /** Jetstream on a local port, for clients nothing intercepts. Intercepted clients use Bluesky's own Jetstream addresses. */
  readonly jetstreamUrl: string;
  /** The proxy for browsers, with what Chrome needs to trust its certificates. */
  readonly proxy: Pick<Proxy, "url" | "spki" | "ca">;
  /** Apps running elsewhere on the LAN, put inside the sandbox. */
  readonly apps: Apps;
  readonly terrarium: Terrarium;
  /** Close every port and dispose of the sandbox, as the end of an `await using` scope does. Closing again waits on the first. Not something to wait for on Ctrl+C while a Cirrus account is running: Miniflare ends the process itself on SIGINT, SIGTERM and SIGHUP, as `Terrarium.dispose` says. */
  close(): Promise<void>;
}

/** Where the control API of the sandbox a Vite config describes is: `TERRARIUM_URL`, or the `host` and `port` it would start on. */
export const controlUrl = ({
  host = DEFAULT_HOST,
  port = DEFAULT_CONTROL_PORT
}: Pick<ServerOptions, "host" | "port">): string =>
  process.env["TERRARIUM_URL"] ?? `http://${host}:${String(port)}`;

/** Whether a sandbox's control API answers at `url`. */
export const isRunning = async (url: string): Promise<boolean> => {
  try {
    return (await fetch(`${url}/health`)).ok;
  } catch {
    return false;
  }
};

export const startServer = async ({
  dir,
  host = DEFAULT_HOST,
  port = DEFAULT_CONTROL_PORT,
  ports = DEFAULT_PORTS,
  groupHost
}: ServerOptions = {}): Promise<Server> => {
  // Loaded here, not where the package is imported: the proxy's certificates (node-forge) and the listeners' sockets (ws) are a server's alone.
  const [{ startProxy }, { serve }] = await Promise.all([
    import("./proxy"),
    import("./serve")
  ]);
  // Everything started is let go, last first, if what comes after it can't start: a port something else holds, say.
  await using starting = new AsyncDisposableStack();
  const terrarium = starting.use(
    await createTerrarium({
      ...(dir !== undefined && { dir }),
      groupHost,
      host,
      ports,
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
      port: ports.proxy ?? port + PROXY_OFFSET,
      file: dir === undefined ? undefined : join(dir, "proxy.json"),
      upgrade: subscribe,
      apps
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
      { host, port: ports.plc }
    )
  );
  const jetstream = starting.use(
    await serve(
      async (request) => terrarium.fetch(request, { from: "local" }),
      {
        host,
        port: ports.jetstream,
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
