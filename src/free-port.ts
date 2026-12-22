import { createServer } from "node:net";
// Not the globals, which a test's fake timers take the place of in this process.
import { setTimeout } from "node:timers";
import { START_MS } from "./engines/ready";

/** A port nothing is listening on right now, as the system gives one. */
const probePort = async (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = createServer();

    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;

      probe.close(() => {
        resolve(port);
      });
    });
  });

/** How long a port handed out is kept from being handed out again: longer than whatever asked has to start (`START_MS`), counting what's started between its asking and that. */
const HELD_MS = 2 * START_MS;

/**
 * Hands out ports nothing is listening on, never the same one twice within `HELD_MS`: a port is free from when it's found until whatever asked for it binds it, and a sandbox starts several things at once, so the system could give two of them the same one. Another process can still take a port in that gap, which only what binds its own port avoids.
 */
export const portsFrom = (
  probe: () => Promise<number>
): (() => Promise<number>) => {
  const held = new Set<number>();

  return async () => {
    for (;;) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each try waits for the one before it to have found a port already handed out.
      const port = await probe();

      if (!held.has(port)) {
        held.add(port);
        setTimeout(() => held.delete(port), HELD_MS).unref();

        return port;
      }
    }
  };
};

/** A port nothing is listening on, for a PDS, a group host or a console to take. */
export const freePort = portsFrom(probePort);
