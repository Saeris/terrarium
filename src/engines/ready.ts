import { setTimeout as sleep } from "node:timers/promises";
import type { Miniflare } from "miniflare";

/**
 * How long anything Terrarium starts has to be ready: a group host, its console, and each Miniflare that runs a Cirrus account or a Worker group host. The reference PDS, which takes far longer to load, has a limit of its own (`READY_MS` in `./reference`).
 *
 * From the README's figures: a Cirrus account takes about a second, two on a saturated machine, and a Worker group host one to three. The reference PDS took up to twenty times as long on a saturated machine as on an idle one, and a minute is twenty times the slowest of these. Past it the start has hung, and waiting longer only holds up whatever waits on the sandbox: in CI, until the job's own limit, which says nothing of why.
 */
export const START_MS = 60_000;

/** A length of time as an error says it. */
export const seconds = (ms: number): string =>
  `${String(ms / 1000)} second${ms === 1000 ? "" : "s"}`;

/** Wait for `work`, or fail with what `late` says once it has taken `ms`. */
export const within = async <T>(
  ms: number,
  work: Promise<T>,
  late: () => string
): Promise<T> => {
  const over = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    over.reject(new Error(late()));
  }, ms);

  try {
    return await Promise.race([work, over.promise]);
  } finally {
    clearTimeout(timer);
  }
};

/** How long a Miniflare that didn't start has to stop. */
const STOP_MS = 5000;

/** Wait for a Miniflare to be ready, for `ms` at most, and stop one that isn't rather than leave it running beside whatever started with it. Miniflare won't stop a `workerd` until it has heard it's ready, so one that never says so is asked to stop and not waited on for long: Miniflare kills it when this process exits, and nothing can sooner. */
export const miniflareReady = async (
  miniflare: Pick<Miniflare, "ready" | "dispose">,
  ms: number,
  late: () => string
): Promise<URL> => {
  try {
    return await within(ms, miniflare.ready, late);
  } catch (error) {
    await Promise.race([
      miniflare.dispose().catch(() => undefined),
      sleep(STOP_MS, undefined, { ref: false })
    ]);

    throw error;
  }
};
