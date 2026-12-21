import type { Faces } from "./outside";
import type { Opening } from "./share";

/** A way to give what listens on this machine an address another device can reach, such as a tunnel. */
export interface Transport {
  /** An address that reaches `target`, a URL on this machine, until what this gives is disposed of. Given up on when `signal` is aborted. */
  open(target: string, signal: AbortSignal): Promise<Opened>;
}

export interface Opened extends AsyncDisposable {
  /** The address, such as `https://quiet-river.trycloudflare.com`. */
  readonly origin: string;
  /** Whether it was seen to be ready, or was only waited for as long as is worth waiting. */
  readonly ready: boolean;
}

/** The faces `transport` gives a share: the app an address at once, and each other of the sandbox's hosts an address of its own the first time it's needed. Each leads to an entrance the share opened for it, which is all that's ever at the end of one. All of them are let go of together. */
export const through =
  (transport: Transport) =>
  async ({
    listen,
    signal
  }: Opening): Promise<Faces & AsyncDisposable & Pick<Opened, "ready">> => {
    const give = async (host: string | undefined): Promise<Opened> => {
      const entrance = await listen(host);

      try {
        return await transport.open(entrance.target, signal);
      } catch (error) {
        await entrance[Symbol.asyncDispose]();
        throw error;
      }
    };
    const app = await give(undefined);
    const opening = new Map<string, Promise<Opened>>();
    const origins = new Map<string, string>();

    return {
      app: app.origin,
      ready: app.ready,
      origin: (host) => origins.get(host),
      async open(host) {
        let opened = opening.get(host);

        if (opened === undefined) {
          opened = give(host);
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
        await Promise.allSettled(
          [Promise.resolve(app), ...opening.values()].map(async (opened) =>
            (await opened)[Symbol.asyncDispose]()
          )
        );
      }
    };
  };
