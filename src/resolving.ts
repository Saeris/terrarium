import { resolve4, resolveNs, Resolver } from "node:dns/promises";
import { setTimeout as delay } from "node:timers/promises";

/**
 * Whether `hostname`, a name given out a moment ago, resolves yet: true once it does, or false if it hasn't within `limit` milliseconds. It's the nameservers of the domain it's under that are asked, not this machine's resolver: one asked too soon remembers for a while that there's no such name, and would go on saying so to the developer, and to everyone else who uses it, after there is.
 */
export const resolves = async (
  hostname: string,
  signal: AbortSignal,
  limit = 20_000
): Promise<boolean> => {
  const until = Date.now() + limit;
  const domain = hostname.split(".").slice(1).join(".");
  const resolver = new Resolver({ timeout: 2000, tries: 1 });
  let asking = false;

  while (Date.now() < until && !signal.aborted) {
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
      await resolver.resolve4(hostname);

      return true;
    } catch {
      // Not yet, or nobody to ask.
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- a moment between one asking and the next.
    await delay(500, undefined, { signal }).catch(() => undefined);
  }

  return false;
};
