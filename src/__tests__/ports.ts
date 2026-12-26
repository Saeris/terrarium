import { randomInt } from "node:crypto";
import { createServer, type Server } from "node:net";

/**
 * Ports for a test, chosen as it runs rather than written into it, so that two runs of this suite on one machine at once (from two worktrees, two coding agents on different branches, or a run beside a watcher) never reach for the same ones and fail each other's tests.
 */

/** How many ports in a row a test is given: a sandbox's own, as `sandboxPorts` lays them out, with room for its PDSes. */
const SIZE = 50;
/** Where they're chosen from: below the ports Linux (from 32768) and Windows (from 49152) give outgoing connections, any of which could take one of ours between finding it free and the sandbox listening on it. And above 10080, the highest port `fetch` refuses to ask anything of ("bad port"), whatever listens there. */
const LOWEST = 10_100;
const HIGHEST = 32_000;
/** How many blocks to try before saying there's none. */
const TRIES = 100;

const listen = async (
  port: number,
  host: string
): Promise<Server | undefined> =>
  new Promise((resolve) => {
    const server = createServer();

    server.once("error", () => {
      resolve(undefined);
    });
    server.listen(port, host, () => {
      resolve(server);
    });
  });

const close = async (server: Server): Promise<void> =>
  new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
  });

/** Whether every port in a block but its last can be listened on at `host`. */
const freeAt = async (base: number, host: string): Promise<boolean> => {
  const probes = await Promise.all(
    Array.from({ length: SIZE - 1 }, async (_, offset) =>
      listen(base + offset, host)
    )
  );

  await Promise.all(
    probes.flatMap((probe) => (probe === undefined ? [] : [close(probe)]))
  );

  return probes.every((probe) => probe !== undefined);
};

const find = async (tries: number): Promise<number> => {
  if (tries === 0) {
    throw new Error(
      `There are no ${String(SIZE)} free ports in a row between ${String(LOWEST)} and ${String(HIGHEST)}.`
    );
  }

  const base = LOWEST + SIZE * randomInt((HIGHEST - LOWEST) / SIZE);
  const claim = await listen(base + SIZE - 1, "127.0.0.1");

  // Windows lets one process listen on 127.0.0.1 and another on 0.0.0.0 at the same port, so a port is free only if it's free at both.
  if (
    claim !== undefined &&
    (await freeAt(base, "127.0.0.1")) &&
    (await freeAt(base, "0.0.0.0"))
  ) {
    claim.unref();

    return base;
  }

  if (claim !== undefined) {
    await close(claim);
  }

  return find(tries - 1);
};

/**
 * The first of 50 ports in a row that nothing on this machine listens on. The last of them is held for as long as the test file's process runs, which is how another run knows they're taken: it passes over a block whose last port it can't have, even before the sandbox given the block listens on the rest.
 */
export const freePorts = async (): Promise<number> => find(TRIES);

/** A sandbox's ports, as `startServer` takes them. */
export interface SandboxPorts {
  readonly port: number;
  readonly ports: {
    readonly plc: number;
    readonly jetstream: number;
    readonly proxy: number;
    readonly pds: number;
  };
}

/** A sandbox's ports from a free base, laid out as `terrarium start` lays out its own from 2580: the PLC directory two above, Jetstream four, the proxy six, and a PDS port for each account from twenty. */
export const sandboxPorts = async (): Promise<SandboxPorts> => {
  const port = await freePorts();

  return {
    port,
    ports: {
      plc: port + 2,
      jetstream: port + 4,
      proxy: port + 6,
      pds: port + 20
    }
  };
};
