import type { Faces } from "./outside";

/** A way to give the dev server an address another device can reach, such as a tunnel. */
export interface Transport {
  /** An address that reaches `target`, a URL on this machine, until what this gives is disposed of. */
  open(target: string): Promise<Opened>;
}

export interface Opened extends AsyncDisposable {
  /** The address, such as `https://quiet-river.trycloudflare.com`. */
  readonly origin: string;
}

/** The faces `transport` gives the dev server at `target`: the app an address at once, and each other of the sandbox's hosts an address of its own the first time it's needed. Every address reaches the same dev server, whose door tells them apart by the name each is asked for at. All of them are let go of together. */
export const through = async (
  transport: Transport,
  target: string
): Promise<Faces & AsyncDisposable> => {
  const app = await transport.open(target);
  const opening = new Map<string, Promise<Opened>>();
  const origins = new Map<string, string>();
  let closed = false;

  return {
    app: app.origin,
    origin: (host) => origins.get(host),
    async open(host) {
      if (closed) {
        return undefined;
      }

      let opened = opening.get(host);

      if (opened === undefined) {
        opened = transport.open(target);
        opening.set(host, opened);
      }

      try {
        const { origin } = await opened;

        origins.set(host, origin);

        return origin;
      } catch (error) {
        // Tried again the next time it's needed.
        opening.delete(host);
        throw error;
      }
    },
    host: (authority) => {
      for (const [host, origin] of origins) {
        if (new URL(origin).host === authority) {
          return host;
        }
      }

      return undefined;
    },
    async [Symbol.asyncDispose]() {
      closed = true;
      // Each address stays one of the set's until it's gone, so whatever reaches it in the meantime still meets the gate.
      await Promise.allSettled(
        [Promise.resolve(app), ...opening.values()].map(async (opened) =>
          (await opened)[Symbol.asyncDispose]()
        )
      );
    }
  };
};
