import { createServer } from "node:net";
// Not the globals, which a test's fake timers take the place of in this process.
import { setTimeout } from "node:timers";
import { START_MS } from "./engines/ready";
import type { Reporter } from "./events";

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
 * Hands out ports nothing is listening on, never the same one twice within `HELD_MS`: a port is free from when it's found until whatever asked for it binds it, and a sandbox starts several things at once, so the system could give two of them the same one. Another process can still take a port in that gap: what can bind its own port does, and what has to be told one is started with `onOwnPort`, which tries another.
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

/** A port nothing is listening on, for a group host that's a command or a console, which have to be told theirs. */
export const freePort = portsFrom(probePort);

/** How the errors of a port that's taken are coded: Node's, and Miniflare's of its `workerd`. */
const IN_USE: ReadonlySet<unknown> = new Set([
  "EADDRINUSE",
  "ERR_ADDRESS_IN_USE"
]);

/** A program Terrarium started couldn't listen on the port it was told, as the program says it: coded as Node codes its own. */
export class PortInUseError extends Error {
  override readonly name = "PortInUseError";
  readonly code = "EADDRINUSE";
}

const isInUse = (error: unknown): error is Error =>
  error instanceof Error && "code" in error && IN_USE.has(error.code);

/** What a program that couldn't listen said, for an error to end with. Node's and Miniflare's own errors say only what Terrarium's does. */
const saidBy = (error: Error): string =>
  error instanceof PortInUseError ? ` ${error.message}` : "";

/** Start something on a port somebody named, or one kept from an earlier run, which others may count on: it's never moved. If something else has it, the error says which port and where it comes from, `source`. */
export const onNamedPort = async <T>(
  port: number,
  source: string,
  start: (port: number) => Promise<T>
): Promise<T> => {
  try {
    return await start(port);
  } catch (error) {
    if (!isInUse(error)) {
      throw error;
    }

    throw new Error(
      `Port ${String(port)}, which comes from ${source}, is already in use (EADDRINUSE). Another sandbox may be running: stop whatever has the port, or change it there.${saidBy(error)}`,
      { cause: error }
    );
  }
};

/** How many ports to try. Losing one to another process is rare, so several in a row is something else going wrong, which trying for ever would hide. */
const TRIES = 5;

/** Start something on a port of Terrarium's own choosing, and on the next it chooses if something else takes that one first. `start` must have let go of everything by the time it fails. */
export const onOwnPort = async <T>({
  choose,
  start,
  report
}: {
  readonly choose: () => number | Promise<number>;
  readonly start: (port: number) => Promise<T>;
  /** Where to say that a port was taken, and another is being tried. */
  readonly report?: Reporter | undefined;
}): Promise<T> => {
  const taken: number[] = [];

  for (;;) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each try waits for the one before it to have failed.
    const port = await choose();

    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- likewise.
      return await start(port);
    } catch (error) {
      if (!isInUse(error)) {
        throw error;
      }

      taken.push(port);

      if (taken.length === TRIES) {
        throw new Error(
          `Every port Terrarium chose for it was already in use (EADDRINUSE): ${taken.join(", ")}.${saidBy(error)}`,
          { cause: error }
        );
      }

      report?.({
        kind: "lifecycle",
        data: {
          state: "starting",
          message: `Something else took port ${String(port)} first, so it's started again on another.`
        }
      });
    }
  }
};
