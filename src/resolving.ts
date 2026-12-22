import { resolve4, resolveNs, Resolver } from "node:dns/promises";
import { request } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import type { Awaiting } from "./transport";

/**
 * Whether an address given out a moment ago works yet: whether its name resolves (`resolves`), and then whether what it leads to answers there (`answers`). Cloudflare has taken from seconds to a quarter of an hour to publish a quick tunnel's name, and its edge then answers with errors of its own on and off for up to half a minute more. Neither gives up by itself: each goes on until it's so, or rejects once `signal` is aborted. Some networks let neither be asked, so each says which step it's on as it goes (`Awaiting`), and what stands in its way there is told from what only takes time.
 */

/** How long a name is asked after every half second, before it's asked after less often, in milliseconds. */
const SOON = 30_000;

/** What a nameserver that has been reached says of a name that isn't there yet: no such name, or no address for it. Anything else, such as a time-out or a refusal, is said once every one of them has failed to answer. */
const NOT_THERE: ReadonlySet<unknown> = new Set(["ENOTFOUND", "ENODATA"]);

/** How long the nameservers go without an answer before it's taken that they can't be asked here, in milliseconds: long enough that a lost packet isn't. */
const SILENT = 10_000;

/** How many answers running show that the edge has settled, a second apart, which takes in four seconds of its going back and forth. A real run saw it done with after five. */
const RUNNING = 5;

/** How long the edge has to answer each time, in milliseconds. */
const PATIENCE = 10_000;

/** What Cloudflare's edge answers with when it has no tunnel for a name, or can't reach the one it has. */
const EDGE_ERRORS: ReadonlySet<number | undefined> = new Set([502, 530]);

/** The addresses `hostname` has, once it has any. It's the nameservers of the domain it's under that are asked, not this machine's resolver: one asked too soon remembers for a while that there's no such name, and would go on saying so to the developer, and to everyone else who uses it, after there is. That resolver is asked only who the nameservers are, which it may be kept from saying too. */
export const resolves = async (
  hostname: string,
  signal: AbortSignal,
  on: (what: Awaiting) => void
): Promise<string[]> => {
  const since = Date.now();
  /** When a nameserver last said anything. */
  let heard = since;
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
    } catch (error) {
      if (
        asking &&
        error instanceof Error &&
        "code" in error &&
        NOT_THERE.has(error.code)
      ) {
        heard = Date.now();
        on("publishing");
      } else if (Date.now() - heard >= SILENT) {
        on("unheard");
      }
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- a moment between one asking and the next.
    await delay(Date.now() - since < SOON ? 500 : 3000, undefined, { signal });
  }
};

/** What came of asking for `hostname` at one of the edge's addresses: an answer from behind the edge; one of the edge's own, or none; or a connection that couldn't be made secure, since what's there has no certificate for the name that this machine trusts, or hangs up on being asked for it. */
type Outcome = "answered" | "unanswered" | "insecure";

/** Ask for `hostname` at `address`, one of the edge's. */
const answersAt = async (
  hostname: string,
  address: string,
  signal: AbortSignal
): Promise<Outcome> =>
  new Promise((resolve) => {
    /** Whether there's a connection that has yet to be made secure. */
    let securing = false;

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
        resolve(
          EDGE_ERRORS.has(response.statusCode) ? "unanswered" : "answered"
        );
      }
    )
      .on("socket", (socket) => {
        socket
          .once("connect", () => {
            securing = true;
          })
          .once("secureConnect", () => {
            securing = false;
          });
      })
      .on("error", () => {
        resolve(securing ? "insecure" : "unanswered");
      })
      .end();
  });

/** Settled once `hostname` answers at `addresses`, which its nameservers gave, by turns, as many times running as show it will go on to. Whatever is said counts, the gate's refusal most of all, which is what anyone uninvited is told. */
export const answers = async (
  hostname: string,
  addresses: readonly string[],
  signal: AbortSignal,
  on: (what: Awaiting) => void
): Promise<void> => {
  let running = 0;
  /** How many running couldn't be made secure, which once is anyone's bad luck. */
  let insecure = 0;

  for (let at = 0; running < RUNNING; at += 1) {
    if (at > 0) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- a moment between one asking and the next.
      await delay(1000, undefined, { signal });
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- one after another.
    const outcome = await answersAt(
      hostname,
      addresses[at % addresses.length] ?? "",
      signal
    );

    running = outcome === "answered" ? running + 1 : 0;
    insecure = outcome === "insecure" ? insecure + 1 : 0;
    on(insecure >= RUNNING ? "untrusted" : "answering");
  }
};
