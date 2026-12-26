import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { isRefusedPort, onNamedPort, onOwnPort, portsFrom } from "../free-port";
import { startServer } from "../server";
import { createTerrarium } from "../terrarium";
import { PROCESS_HOOK_MS } from "./hooks";

// A sandbox starts several things at once, and each asks for a free port before it binds one. The system may name the same port to two that ask in turn, since the first has closed its probe by then, and whichever binds second fails to start: seen in CI as "Address already in use" for a group host started beside its console.
describe("free ports for what a sandbox starts", () => {
  it("never hands out the same port twice while the first to ask may not have bound it yet", async () => {
    const named = [41_121, 41_121, 41_121, 41_122];
    const freePort = portsFrom(async () => named.shift() ?? 0);

    await expect(freePort()).resolves.toBe(41_121);
    await expect(freePort()).resolves.toBe(41_122);
  });
});

describe("starting something on a port of Terrarium's choosing", () => {
  // Started again for any failure, a program that's broken would be broken five times over, and what it did on the way done five times.
  it("tries another only when the port was taken", async () => {
    const tried: number[] = [];

    await expect(
      onOwnPort({
        choose: () => 41_121,
        async start(port) {
          tried.push(port);
          throw new Error("no database");
        }
      })
    ).rejects.toThrow("no database");
    expect(tried).toEqual([41_121]);
  });
});

// `fetch` asks nothing of some ports, whatever listens there: 10080 is the highest. A sandbox given one started, and then nothing could reach it: `terrarium run --port 10080` ended with a bare "fetch failed", as a test did once in 440 runs when its block of ports began at 10050.
describe("a port that fetch refuses to connect to", () => {
  /** What says so, and that `source` is where the port is from. */
  const refused = (port: number, source: string): string =>
    `Port ${String(port)}, which comes from ${source}, is one that \`fetch\` and browsers refuse to connect to`;

  // The list is a copy of the Fetch standard's, which Node follows. When that changes, this says the copy is behind, and what by.
  it("is every port this Node's fetch refuses, and no other", async () => {
    /** Ends a request that got past the check of its port, before it connects to anything. */
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- all of a dispatcher that a request reaches before it connects
    const dispatcher = {
      dispatch(): never {
        throw new Error("past the check of its port");
      }
    } as unknown as NonNullable<RequestInit["dispatcher"]>;
    const bad: number[] = [];

    for (let port = 1; port <= 65_535; port += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one after another: none of them connects to anything.
      const why = await fetch(`http://127.0.0.1:${String(port)}`, {
        dispatcher
      }).then(
        () => undefined,
        (error: unknown) =>
          error instanceof Error && error.cause instanceof Error
            ? error.cause.message
            : undefined
      );

      if (why === "bad port") {
        bad.push(port);
      }
    }

    const ours = Array.from({ length: 65_535 }, (_, index) => index + 1).filter(
      (port) => isRefusedPort(port)
    );

    // Not a Node that refuses none, which would hold the list to nothing.
    expect(bad).toContain(10_080);
    expect(ours).toEqual(bad);
  }, 30_000);

  it("is never started on when somebody names it, and the error says where it's from", async () => {
    let started = false;

    await expect(
      onNamedPort(10_080, "`ports.plc`", async () => {
        started = true;
      })
    ).rejects.toThrow(refused(10_080, "`ports.plc`"));
    expect(started).toBe(false);
  });

  it(
    "stops a sandbox given it as its own port before anything of it listens there",
    async () => {
      const starting = startServer({
        port: 10_080,
        ports: { plc: 0, jetstream: 0, pds: 0, proxy: 0 }
      });

      await expect(starting).rejects.toThrow(
        refused(10_080, "`port` (`--port`)")
      );
    },
    PROCESS_HOOK_MS
  );

  // Nothing listens on the first PDS port until there's an account. Left until then, a sandbox on `--port 5980` would start, and fail only as its first account is made.
  it(
    "stops a sandbox whose first PDS would be on it as it starts, not when the first account is made",
    async () => {
      // Everything else on free ports, so nothing here is bound to a port of this test's choosing even where the sandbox does start.
      const starting = startServer({
        port: 0,
        ports: { plc: 0, jetstream: 0, pds: 6000, proxy: 0 }
      });

      try {
        await expect(starting).rejects.toThrow(refused(6000, "`ports.pds`"));
      } finally {
        await starting.then(
          async (server) => server.close(),
          () => undefined
        );
      }
    },
    PROCESS_HOOK_MS
  );

  // Only the first PDS port is anybody's choice. The rest are counted up from it, and would count onto 10080 from anywhere just below.
  it(
    "is passed over as PDS ports are counted up",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "terrarium-refused-port-"));

      try {
        {
          // Not listening, so no port here is bound: what each PDS would answer on is kept all the same.
          await using terrarium = await createTerrarium({
            dir,
            ports: { plc: 0, jetstream: 0, pds: 10_079 }
          });

          await terrarium.createAccount({ name: "alice" });
          await terrarium.createAccount({ name: "bob" });
        }

        const kept = JSON.parse(
          await readFile(join(dir, "terrarium.json"), "utf8")
        ) as { accounts: { name: string; port: number }[] };

        expect(kept.accounts.map(({ name, port }) => [name, port])).toEqual([
          ["alice", 10_079],
          ["bob", 10_081]
        ]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    PROCESS_HOOK_MS
  );
});
