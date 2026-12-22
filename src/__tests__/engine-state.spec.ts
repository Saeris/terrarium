import { describe, expect, it, vi } from "vite-plus/test";
import type { WebSocket } from "ws";
import { createTerrarium } from "../terrarium";

/**
 * What the sandbox does about an engine that doesn't behave, seen from outside: a reference PDS the test stands in for, whose firehose opens, hangs, drops and comes back as each case needs. Its real process takes seconds to start and can't be asked to.
 */

const { pds } = vi.hoisted(() => ({
  pds: {
    /** Opens its firehose. */
    upgrade: async (_url: string) => new EventTarget() as unknown as WebSocket
  }
}));

// Nothing here starts a real process, so nothing here needs a minute.
vi.mock(import("../engines/ready"), async (original) => ({
  ...(await original()),
  START_MS: 200 as 60_000
}));

vi.mock(import("../engines/reference"), async (original) => ({
  ...(await original()),
  startReference: async ({ port }) => ({
    runtime: `http://127.0.0.1:${String(port)}`,
    fetch: async () => Response.json({ did: "did:plc:reference" }),
    upgrade: async (url) => pds.upgrade(url),
    async dispose() {
      // Nothing to stop.
    }
  })
}));

describe("a host whose firehose never opens", () => {
  // It's the last thing a start waits for: a host that takes the connection and says nothing would hold the whole sandbox's start, as one that never starts would.
  it("fails the start, saying which it was", async () => {
    pds.upgrade = async () => Promise.withResolvers<never>().promise;

    await using terrarium = await createTerrarium();

    await expect(terrarium.startReferencePds()).rejects.toThrow(
      /pds:reference.*firehose didn't open in 0.2 seconds/su
    );
  });
});
