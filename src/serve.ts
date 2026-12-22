import { createServer, ServerResponse, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import { buffer } from "node:stream/consumers";
import { WebSocketServer, type WebSocket } from "ws";
import { once } from "./lifetime";

/** A `fetch` handler on a socket, for the parts of Terrarium that aren't already listening (the control API, the PLC directory, Jetstream). */

export interface Listening extends AsyncDisposable {
  readonly url: string;
  /** Stop listening, and end every connection and WebSocket on it, as the end of an `await using` scope does. Closing again waits on the first. */
  close(): Promise<void>;
}

export interface ServeOptions {
  readonly host: string;
  readonly port: number;
  /** Accept WebSocket upgrades, and hand each socket over with the URL it was opened with. */
  readonly upgrade?: (url: URL, socket: WebSocket) => void;
  /** Which upgrades `handler` answers instead, over HTTP, before any socket opens: one it refuses. */
  readonly refuses?: (url: URL) => boolean;
}

/** An HTTP answer to a request to upgrade, whose connection Node hands over raw, with nothing to answer it with. The connection ends with the answer. */
export const answering = (
  incoming: IncomingMessage,
  stream: Duplex
): ServerResponse => {
  const outgoing = new ServerResponse(incoming);

  outgoing.shouldKeepAlive = false;
  outgoing.once("finish", () => stream.end());
  // A client gone before its answer isn't a failure, and Node hears nothing more of a connection it has handed over.
  stream.on("error", () => stream.destroy());

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Node types it as any stream, but it's the connection, or the TLS connection over it.
  outgoing.assignSocket(stream as Socket);

  return outgoing;
};

export const serve = async (
  handler: (request: Request) => Promise<Response>,
  { host, port, upgrade, refuses }: ServeOptions
): Promise<Listening> => {
  const origin = `http://${host}:${String(port)}`;
  const sockets = upgrade && new WebSocketServer({ noServer: true });
  const answer = (
    incoming: IncomingMessage,
    outgoing: ServerResponse
  ): void => {
    void (async (): Promise<void> => {
      const headers = new Headers();

      for (const [name, value] of Object.entries(incoming.headers)) {
        for (const each of [value ?? []].flat()) {
          headers.append(name, each);
        }
      }

      const hasBody = incoming.method !== "GET" && incoming.method !== "HEAD";
      const response = await handler(
        new Request(`${origin}${incoming.url ?? "/"}`, {
          method: incoming.method ?? "GET",
          headers,
          ...(hasBody && { body: await buffer(incoming) })
        })
      ).catch(
        (error: unknown) =>
          new Response(error instanceof Error ? error.message : String(error), {
            status: 500
          })
      );

      outgoing.writeHead(response.status, [...response.headers].flat());
      outgoing.end(Buffer.from(await response.arrayBuffer()));
    })();
  };
  const server = createServer(answer);

  // A connection left idle is its client's to close. Node closes one itself after 6 seconds by default, and when this process is busy as that time runs out, it closes connections that already have a request waiting in them, which the operating system answers by resetting the connection: the request is lost, and a client can't safely send a POST again. Only the client knows whether it's about to send, so only it can close one without that race.
  server.keepAliveTimeout = 0;

  if (sockets) {
    server.on("upgrade", (incoming, stream, head) => {
      const url = new URL(incoming.url ?? "/", origin);

      if (refuses?.(url)) {
        answer(incoming, answering(incoming, stream));

        return;
      }

      sockets.handleUpgrade(incoming, stream, head, (socket) => {
        upgrade(url, socket);
      });
    });
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });

  const close = once(
    async () =>
      new Promise<void>((resolve) => {
        // Open sockets would hold the server open forever.
        for (const socket of sockets?.clients ?? []) {
          socket.terminate();
        }

        sockets?.close();
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      })
  );

  return { url: origin, close, [Symbol.asyncDispose]: close };
};
