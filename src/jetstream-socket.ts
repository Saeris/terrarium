import { JETSTREAM_HOSTS } from "./hosts";
import type { Filter, Jetstream, JetstreamEvent } from "./jetstream";
import { STOPPED, SUBSCRIBE_EVENTS, subscribeEvents } from "./jetstream-v2";

/**
 * A client's socket on Jetstream, as every interceptor hands one over: where clients subscribe, and the protocol each path speaks. Apart from Jetstream itself, so an interceptor loads only this, and not the firehose decoding Jetstream does.
 */

/** Jetstream's query string, as a filter. */
export const filterFrom = (url: URL): Filter => {
  const cursor = url.searchParams.get("cursor");

  return {
    wantedDids: url.searchParams.getAll("wantedDids"),
    wantedCollections: url.searchParams.getAll("wantedCollections"),
    ...(cursor !== null && { cursor: Number(cursor) })
  };
};

/** Bluesky's Jetstream path, which Terrarium's `JetstreamEvent`s are the messages of. */
export const SUBSCRIBE = "/subscribe";

/** Every address a client subscribes at, on each of Bluesky's hosts and both streams, as one pattern: what Mock Service Worker's `ws.link` takes, since each link it makes listens on a channel it shares across the process and never lets go. */
export const JETSTREAM_SOCKETS = new RegExp(
  `^wss://(?:${[...JETSTREAM_HOSTS].join("|")})(?:${SUBSCRIBE}|${SUBSCRIBE_EVENTS})$`.replaceAll(
    ".",
    "\\."
  ),
  "u"
);

/** The last event sent on `/subscribe`, and its frame. */
let lastEvent: JetstreamEvent | undefined;
let lastFrame = "";

/** An event as `/subscribe` sends it. Jetstream hands each event to every subscriber in turn, so it's serialised once for all of them, where it was once for each: 1.1 ms an event with 1,000 subscribers. */
const frameOf = (event: JetstreamEvent): string => {
  if (event !== lastEvent) {
    lastFrame = JSON.stringify(event);
    lastEvent = event;
  }

  return lastFrame;
};

/** A client's end of a Jetstream socket, as each interceptor has it. */
export interface JetstreamClient {
  send(frame: string): void;
  close(code: number, reason: string): void;
}

/** What an interceptor tells Jetstream about the client. */
export interface JetstreamConnection {
  /** The client sent a frame. */
  receive(): void;
  /** The client went. */
  close(): void;
}

/**
 * A client opening a socket at `url`, answered in the protocol its path asks for: `/subscribe`, or v2's `/xrpc/network.bsky.jetstream.subscribeEvents`. Undefined for any other path, for the interceptor to refuse in its own way. Every interceptor goes through here, so they all speak both.
 */
export const accept = (
  jetstream: Jetstream,
  url: URL,
  client: JetstreamClient
): JetstreamConnection | undefined => {
  if (url.pathname !== SUBSCRIBE && url.pathname !== SUBSCRIBE_EVENTS) {
    return undefined;
  }

  // An interceptor can outlive the sandbox: a client that comes after it has gone is told at once, as a stopped server's are.
  if (jetstream.closed) {
    client.close(1001, STOPPED);

    return {
      receive() {
        // Already closed.
      },
      close() {
        // Nothing was subscribed.
      }
    };
  }

  if (url.pathname === SUBSCRIBE_EVENTS) {
    return subscribeEvents(jetstream, url, client);
  }

  const stop = jetstream.subscribe(
    filterFrom(url),
    (event) => {
      client.send(frameOf(event));
    },
    () => {
      client.close(1001, STOPPED);
    }
  );

  return {
    receive() {
      // v1's options_update isn't emulated: what a client sends is ignored.
    },
    close: stop
  };
};
