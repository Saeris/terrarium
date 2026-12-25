import { describe, expect, it, vi } from "vite-plus/test";
import type { WebSocket } from "ws";
import { createTerrarium } from "../terrarium";
import { sandboxPorts } from "./ports";

/**
 * What the sandbox does about an engine that doesn't behave, seen from outside: a reference PDS the test stands in for, whose firehose opens, hangs, drops and comes back as each case needs. Its real process takes seconds to start and can't be asked to.
 */

const { pds } = vi.hoisted(() => ({
  pds: {
    /** Opens its firehose, which `listen` listens to from before it opens. */
    upgrade: async (
      _url: string,
      _listen?: (socket: WebSocket) => void
    ): Promise<WebSocket> => new EventTarget() as unknown as WebSocket,
    /** Settled when its process ends on its own, with how. */
    died: Promise.withResolvers<string>().promise,
    /** Stops it, given the control API it was started with. */
    dispose: async (_control: string) => {
      // Nothing to stop.
    }
  }
}));

// Nothing here starts a real process, so nothing here needs a minute.
vi.mock(import("../engines/ready"), async (original) => ({
  ...(await original()),
  START_MS: 200 as 60_000,
  RETRY_MS: [1, 1, 1]
}));

vi.mock(import("../engines/reference"), async (original) => ({
  ...(await original()),
  startReference: async ({ port, control }) => ({
    runtime: `http://127.0.0.1:${String(port)}`,
    fetch: async () => Response.json({ did: "did:plc:reference" }),
    upgrade: async (url, listen) => pds.upgrade(url, listen),
    died: pds.died,
    dispose: async () => pds.dispose(control)
  })
}));

/** A firehose that opens and says nothing. */
const quiet = async (
  _url: string,
  listen?: (socket: WebSocket) => void
): Promise<WebSocket> => {
  const socket = new EventTarget() as unknown as WebSocket;

  listen?.(socket);

  return socket;
};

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

    pds.upgrade = quiet;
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

/** What the reference PDS said of itself, in order. */
const states = async (
  terrarium: Awaited<ReturnType<typeof createTerrarium>>
): Promise<string[]> =>
  (
    await terrarium.events.list({
      component: "pds:reference",
      kinds: ["lifecycle"]
    })
  ).map((event) =>
    event.kind === "lifecycle"
      ? `${event.data.state} ${event.data.message ?? ""}`
      : ""
  );

describe("a host whose firehose drops", () => {
  // One that takes a connection and closes it, over and over, would otherwise be asked again without a pause for as long as the sandbox runs, taking a CI runner's whole core.
  it("is asked again less and less often, and given up on in the end, saying so", async () => {
    let asked = 0;

    pds.dispose = async () => undefined;
    pds.upgrade = async (url, listen) => {
      const socket = await quiet(url, listen);

      asked += 1;
      setTimeout(() => {
        (socket as unknown as EventTarget).dispatchEvent(new Event("close"));
      }, 1);

      return socket;
    };

    await using terrarium = await createTerrarium();

    await terrarium.startReferencePds();
    await vi.waitFor(
      async () => {
        expect((await states(terrarium)).at(-1)).toMatch(/^lost .*firehose/su);
      },
      { timeout: 5000 }
    );

    // Once at first, and once after each wait.
    expect(asked).toBe(4);
  });
});

describe("a reference PDS whose process dies", () => {
  // It's one process for every account on it. Said to be running, the next test to make an account there gets a bare ECONNREFUSED, a long way from what happened.
  it("isn't said to be running, and says how it died to whatever needs it next", async () => {
    const dying = Promise.withResolvers<string>();

    pds.upgrade = quiet;
    pds.died = dying.promise;

    const { ports } = await sandboxPorts();
    await using terrarium = await createTerrarium({ listen: true, ports });

    await terrarium.createAccount({ name: "rae", engine: "reference" });
    expect(terrarium.referencePdses()).toHaveLength(1);
    expect(terrarium.account("rae")?.local).toBeDefined();

    dying.resolve("exit 7, after printing: out of memory");
    await vi.waitFor(() => {
      expect(terrarium.referencePdses()).toEqual([]);
    });

    expect(terrarium.account("rae")?.local).toBeUndefined();
    await expect(terrarium.startReferencePds()).rejects.toThrow(
      /pds:reference stopped on its own: exit 7.*out of memory/su
    );
    await expect(
      terrarium.createAccount({ name: "sam", engine: "reference" })
    ).rejects.toThrow(/exit 7/u);
    await expect(
      terrarium.fetch("https://reference.terrarium.test/xrpc/_health")
    ).rejects.toThrow(/exit 7/u);
  });
});
