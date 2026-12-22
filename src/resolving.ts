import { resolve4, resolveNs, Resolver } from "node:dns/promises";
import { request } from "node:https";
import { setTimeout as delay } from "node:timers/promises";

/**
 * Whether an address given out a moment ago works yet: whether its name resolves (`resolves`), and then whether what it leads to answers there (`answers`). Cloudflare has taken from seconds to a quarter of an hour to publish a quick tunnel's name, and its edge then answers with errors of its own on and off for up to half a minute more. Neither gives up by itself: each goes on until it's so, or rejects once `signal` is aborted.
 */

/** How long a name is asked after every half second, before it's asked after less often, in milliseconds. */
const SOON = 30_000;

/** How many answers running show that the edge has settled, a second apart, which takes in four seconds of its going back and forth. A real run saw it done with after five. */
const RUNNING = 5;

/** How long the edge has to answer each time, in milliseconds. */
const PATIENCE = 10_000;

/** What Cloudflare's edge answers with when it has no tunnel for a name, or can't reach the one it has. */
const EDGE_ERRORS: ReadonlySet<number | undefined> = new Set([502, 530]);

/** The addresses `hostname` has, once it has any. It's the nameservers of the domain it's under that are asked, not this machine's resolver: one asked too soon remembers for a while that there's no such name, and would go on saying so to the developer, and to everyone else who uses it, after there is. */
export const resolves = async (
  hostname: string,
  signal: AbortSignal
): Promise<string[]> => {
  const since = Date.now();
  const domain = hostname.split(".").slice(1).join(".");
  const resolver = new Resolver({ timeout: 2000, tries: 1 });
  let asking = false;

  for (;;) {
    signal.throwIfAborted();

    try {
      if (!asking) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- until it answers.
        const servers = (await resolveNs(domain)).slice(0, 2);
        // oxlint-disable-next-line eslint/no-await-in-loop -- until they're known.
        const addresses = await Promise.all(
          servers.map(async (server) => resolve4(server))
        );

        resolver.setServers(addresses.flat());
        asking = true;
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- asked again until it's there.
      return await resolver.resolve4(hostname);
    } catch {
      // Not yet, or nobody to ask.
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- a moment between one asking and the next.
    await delay(Date.now() - since < SOON ? 500 : 3000, undefined, { signal });
  }
};

/** Whether anything but Cloudflare's edge itself answers for `hostname` at `address`, one of the edge's. */
const answersAt = async (
  hostname: string,
  address: string,
  signal: AbortSignal
): Promise<boolean> =>
  new Promise((resolve) => {
    request(
      {
        // The address itself, so nobody is asked for the name.
        host: address,
        servername: hostname,
        headers: { host: hostname },
        // A connection of its own each time, as each browser's is.
        agent: false,
        signal: AbortSignal.any([signal, AbortSignal.timeout(PATIENCE)])
      },
      (response) => {
        response.on("error", () => undefined).resume();
        resolve(!EDGE_ERRORS.has(response.statusCode));
      }
    )
      .on("error", () => {
        resolve(false);
      })
      .end();
  });

/** Settled once `hostname` answers at `addresses`, which its nameservers gave, by turns, as many times running as show it will go on to. Whatever is said counts, the gate's refusal most of all, which is what anyone uninvited is told. */
export const answers = async (
  hostname: string,
  addresses: readonly string[],
  signal: AbortSignal
): Promise<void> => {
  let running = 0;

  for (let at = 0; running < RUNNING; at += 1) {
    if (at > 0) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- a moment between one asking and the next.
      await delay(1000, undefined, { signal });
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- one after another.
    running = (await answersAt(
      hostname,
      addresses[at % addresses.length] ?? "",
      signal
    ))
      ? running + 1
      : 0;
  }
};
