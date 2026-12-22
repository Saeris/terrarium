import type { Faces } from "./outside";
import type { Opening } from "./share";

/** A way to give what listens on this machine an address another device can reach, such as a tunnel. */
export interface Transport {
  /** An address that reaches `target`, a URL on this machine, until what this gives is disposed of: known before it can be used, which `ready` says. Given up on when `signal` is aborted. */
  open(target: string, signal: AbortSignal): Promise<Opened>;
}

export interface Opened extends AsyncDisposable {
  /** The address, such as `https://quiet-river.trycloudflare.com`. */
  readonly origin: string;
  /** Settled once the address has been seen to work, however many minutes that takes, and never only because time has passed. Rejects if what's behind it stops first, or `signal` is aborted. */
  readonly ready: Promise<void>;
}

/** An address that's been seen to work, to let go of. */
interface Given extends AsyncDisposable {
  readonly origin: string;
}

/** The faces `transport` gives a share: the app an address at once, and each other of the sandbox's hosts an address of its own the first time it's needed. None is told of until it's been seen to work, the app's included, so nobody is ever sent to one that doesn't. Each leads to an entrance the share opened for it, which is all that's ever at the end of one. All of them are let go of together. */
export const through =
  (transport: Transport) =>
  async ({ listen, signal }: Opening): Promise<Faces & AsyncDisposable> => {
    /** A tunnel to an entrance of its own, let go of together, once it works. */
    const give = async (
      host: string | undefined,
      abandoned: AbortSignal
    ): Promise<Given> => {
      const entrance = await listen(host);
      let opened: Opened | undefined;
      const letGo = async (): Promise<void> => {
        await entrance[Symbol.asyncDispose]();
        await opened?.[Symbol.asyncDispose]();
      };

      try {
        opened = await transport.open(entrance.target, abandoned);
        await opened.ready;

        return { origin: opened.origin, [Symbol.asyncDispose]: letGo };
      } catch (error) {
        await letGo();
        throw error;
      }
    };
    const app = await give(undefined, signal);
    /** Each other host's, being opened or open, and what gives up on it. */
    const opening = new Map<
      string,
      { readonly given: Promise<Given>; readonly stop: AbortController }
    >();
    const origins = new Map<string, string>();
    const close = async (host: string): Promise<void> => {
      const lent = opening.get(host);

      opening.delete(host);
      origins.delete(host);
      // One that's still opening may be for minutes yet.
      lent?.stop.abort();
      await (await lent?.given.catch(() => undefined))?.[Symbol.asyncDispose]();
    };

    return {
      app: app.origin,
      origin: (host) => origins.get(host),
      async open(host) {
        let lent = opening.get(host);

        if (lent === undefined) {
          const stop = new AbortController();

          lent = {
            given: give(host, AbortSignal.any([signal, stop.signal])),
            stop
          };
          opening.set(host, lent);
        }

        try {
          const { origin } = await lent.given;

          // Unless it was taken back meanwhile.
          if (opening.get(host) !== lent) {
            return undefined;
          }

          origins.set(host, origin);

          return origin;
        } catch (error) {
          // Given up on since it was taken back, which is no failure.
          if (lent.stop.signal.aborted) {
            return undefined;
          }

          // Tried again the next time it's needed.
          if (opening.get(host) === lent) {
            opening.delete(host);
          }

          throw error;
        }
      },
      close,
      host: (authority) => {
        for (const [host, origin] of origins) {
          if (new URL(origin).host === authority) {
            return host;
          }
        }

        return undefined;
      },
      async [Symbol.asyncDispose]() {
        await Promise.allSettled([
          app[Symbol.asyncDispose](),
          ...[...opening.keys()].map(close)
        ]);
      }
    };
  };
