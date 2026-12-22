import { describe, expect, it, vi } from "vite-plus/test";
import type { WebSocket } from "ws";
import { createTerrarium } from "../terrarium";

/**
 * What the sandbox does about an engine that doesn't behave, seen from outside: a reference PDS the test stands in for, whose firehose opens, hangs, drops and comes back as each case needs. Its real process takes seconds to start and can't be asked to.
 */

const { pds } = vi.hoisted(() => ({
  pds: {
    /** Opens its firehose. */
    upgrade: async (_url: string) => new EventTarget() as unknown as WebSocket,
    /** Stops it, given the control API it was started with. */
    dispose: async (_control: string) => {
      // Nothing to stop.
    }
  }
}));

// Nothing here starts a real process, so nothing here needs a minute.
vi.mock(import("../engines/ready"), async (original) => ({
  ...(await original()),
  START_MS: 200 as 60_000
}));

vi.mock(import("../engines/reference"), async (original) => ({
  ...(await original()),
  startReference: async ({ port, control }) => ({
    runtime: `http://127.0.0.1:${String(port)}`,
    fetch: async () => Response.json({ did: "did:plc:reference" }),
    upgrade: async (url) => pds.upgrade(url),
    dispose: async () => pds.dispose(control)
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

describe("a sandbox one of whose engines won't stop", () => {
  // On Windows a virus scanner that has a temporary directory open is enough. Everything else has to be let go of all the same: a listener left open keeps the test's process from ever exiting, and in CI the job runs to its limit with every test passed.
  it("lets go of everything else, then says what didn't stop", async () => {
    const controls: string[] = [];

    pds.upgrade = async () => new EventTarget() as unknown as WebSocket;
    pds.dispose = async (control) => {
      controls.push(control);

      throw new Error(`EBUSY ${String(controls.length)}`);
    };

    const terrarium = await createTerrarium();

    await terrarium.startReferencePds("east");
    await terrarium.startReferencePds("west");

    // Every failure is in the message too, which is all a test's report shows.
    await expect(terrarium.dispose()).rejects.toMatchObject({
      name: "AggregateError",
      message: expect.stringMatching(/pds:east.*EBUSY.*pds:west.*EBUSY/su),
      errors: [expect.any(Error), expect.any(Error)]
    });

    // The private control API each reference PDS reaches the sandbox through.
    expect(controls).toHaveLength(2);
    await Promise.all(
      controls.map(async (control) =>
        expect(fetch(`${control}/health`)).rejects.toThrow()
      )
    );
    await expect(
      terrarium.events.list({ component: "terrarium", kinds: ["lifecycle"] })
    ).resolves.toContainEqual(
      expect.objectContaining({ data: { state: "stopped" } })
    );
  });
});
