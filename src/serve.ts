import { createServer, ServerResponse, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import { buffer } from "node:stream/consumers";
import { WebSocketServer, type WebSocket } from "ws";
import { once } from "./lifetime";

/** A `fetch` handler on a socket, for the parts of Terrarium that aren't already listening (the control API, the PLC directory, Jetstream). */

export interface Listening extends AsyncDisposable {
  readonly url: string;
  /** The port it was given, or the one it got for 0. */
  readonly port: number;
  /** Stop listening, and end every connection and WebSocket on it, as the end of an `await using` scope does. Closing again waits on the first. */
  close(): Promise<void>;
}

export interface ServeOptions {
  readonly host: string;
  /** The port to listen on, or 0 for any free one, which `url` then has. */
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

/** Node's request as a `fetch` handler takes one, its body read. Rejects for one that can't be: a method no `Request` has (`TRACE`), a target that isn't a path, a body its client went before finishing. */
const requestFrom = async (
  incoming: IncomingMessage,
  origin: string
): Promise<Request> => {
  const headers = new Headers();

  for (const [name, value] of Object.entries(incoming.headers)) {
    for (const each of [value ?? []].flat()) {
      headers.append(name, each);
    }
  }

  const hasBody = incoming.method !== "GET" && incoming.method !== "HEAD";

  return new Request(`${origin}${incoming.url ?? "/"}`, {
    method: incoming.method ?? "GET",
    headers,
    ...(hasBody && { body: await buffer(incoming) })
  });
};

/** What a failure is answered with: why, under `status`. */
const failed =
  (status: number) =>
  (error: unknown): Response =>
    new Response(error instanceof Error ? error.message : String(error), {
      status
    });

export const serve = async (
  handler: (request: Request) => Promise<Response>,
  { host, port, upgrade, refuses }: ServeOptions
): Promise<Listening> => {
  let bound = port;
  /** Where it listens: with the port it was given, until it knows the one it got. */
  let origin = `http://${host}:${String(port)}`;
  const sockets = upgrade && new WebSocketServer({ noServer: true });
  const answer = (
    incoming: IncomingMessage,
    outgoing: ServerResponse
  ): void => {
    // Nothing hears this fail, and a failure nothing hears ends the process, and the sandbox with it: whatever goes wrong with one request ends here.
    void (async (): Promise<void> => {
      try {
        const request = await requestFrom(incoming, origin).catch(failed(400));
        const response =
          request instanceof Response
            ? request
            : await handler(request).catch(failed(500));
        const body = Buffer.from(await response.arrayBuffer());

        outgoing.writeHead(response.status, [...response.headers].flat());
        outgoing.end(body);
      } catch {
        // An answer that broke off, such as one from an app that hung up halfway: its client is hung up on in turn, rather than told it has it all.
        outgoing.destroy();
      }
    })();
  };
  const server = createServer(answer);

  // A connection left idle is its client's to close. Node closes one itself after 6 seconds by default, and when this process is busy as that time runs out, it closes connections that already have a request waiting in them, which the operating system answers by resetting the connection: the request is lost, and a client can't safely send a POST again. Only the client knows whether it's about to send, so only it can close one without that race.
  server.keepAliveTimeout = 0;

  if (sockets) {
    server.on("upgrade", (incoming, stream, head) => {
      const target = incoming.url ?? "/";

      if (!URL.canParse(target, origin)) {
        answering(incoming, stream).writeHead(400).end();

        return;
      }

      const url = new URL(target, origin);

      if (refuses?.(url)) {
        answer(incoming, answering(incoming, stream));

        return;
      }

      sockets.handleUpgrade(incoming, stream, head, (socket) => {
        // A frame that isn't one, say, which the socket closes itself for.
        socket.on("error", () => undefined);
        upgrade(url, socket);
      });
    });
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });

  const address = server.address();

  if (typeof address === "object" && address !== null) {
    bound = address.port;
    origin = `http://${host}:${String(bound)}`;
  }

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

  return { url: origin, port: bound, close, [Symbol.asyncDispose]: close };
};
