import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  deriveDidFromGenesisOp,
  signOperation,
  type UnsignedOperation
} from "@atcute/did-plc";
import * as CBOR from "@atcute/cbor";
import * as CID from "@atcute/cid";
import { keyFrom, newKey } from "../keys";
import { createPlc } from "../plc";
import { createTerrarium } from "../terrarium";
import { PROCESS_HOOK_MS } from "./hooks";

/**
 * A test of an app that reads the clock, whose event is tomorrow or whose session has run out, fakes it with `vi.useFakeTimers()`, in the process the sandbox is in too. Vitest puts its own in place of the globals: `Date`, `setTimeout` and the rest. The sandbox stands for the network, which goes on whatever a test does to its own clock.
 */

const NOTE = "dev.terrarium.test.note";

/** Vitest's fake timers for the rest of a test, at `now`. */
const fakeClock = (now?: string): void => {
  vi.useFakeTimers(now === undefined ? {} : { now: new Date(now) });
  onTestFinished(() => {
    vi.useRealTimers();
  });
};

describe("a sandbox in a test with a fake clock", () => {
  // The directory answered that it had taken the update, went on serving the document from before it, and refused every update after that, which named one it didn't think was the latest.
  it("takes a change to an identity made after the clock is set back, and the next", async () => {
    const plc = await createPlc();
    const rotation = await keyFrom(await newKey());
    const unsigned: UnsignedOperation = {
      type: "plc_operation",
      prev: null,
      alsoKnownAs: ["at://alice.test"],
      rotationKeys: [await rotation.exportPublicKey("did")],
      verificationMethods: {},
      services: {}
    };
    const genesis = await signOperation(unsigned, rotation);
    const did = await deriveDidFromGenesisOp(genesis);
    const submit = async (operation: unknown): Promise<number> =>
      (
        await plc.fetch(
          new Request(`http://plc.test/${did}`, {
            method: "POST",
            body: JSON.stringify(operation)
          })
        )
      ).status;

    await expect(submit(genesis)).resolves.toBe(200);
    fakeClock("2020-01-01");

    let last = genesis;

    for (const handle of ["renamed.test", "again.test"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each operation names the one before it.
      last = await signOperation(
        {
          ...unsigned,
          // oxlint-disable-next-line eslint/no-await-in-loop -- likewise.
          prev: CID.toString(
            // oxlint-disable-next-line eslint/no-await-in-loop -- likewise.
            await CID.create(CID.CODEC_DCBOR, CBOR.encode(last))
          ),
          alsoKnownAs: [`at://${handle}`]
        },
        rotation
      );
      // oxlint-disable-next-line eslint/no-await-in-loop -- likewise.
      await expect(submit(last)).resolves.toBe(200);
      expect(plc.current(did)).toMatchObject({ handle });
    }
  });

  // The app under test waited for an event that had happened, and that Jetstream had.
  it(
    "delivers what happens to a client of its Jetstream",
    async () => {
      await using terrarium = await createTerrarium();

      await terrarium.createAccount({ name: "alice" });

      const socket = terrarium.connect(
        `${terrarium.jetstreamUrl}?wantedCollections=${NOTE}`
      );

      await new Promise<void>((resolve) => {
        socket.onopen = resolve;
      });

      const heard = new Promise<string>((resolve) => {
        socket.onmessage = ({ data }) => {
          resolve(data);
        };
      });

      fakeClock();
      await terrarium.seed("alice", [
        { collection: NOTE, rkey: "one", record: { text: "hi" } }
      ]);
      await expect(heard).resolves.toContain('"rkey":"one"');
      // Before the sandbox is disposed: Miniflare stops on the global timers.
      vi.useRealTimers();
    },
    PROCESS_HOOK_MS
  );

  // Faked before the sandbox makes an account, in a `beforeEach` say.
  it(
    "starts a PDS",
    async () => {
      await using terrarium = await createTerrarium();

      fakeClock();
      await expect(
        terrarium.createAccount({ name: "alice" })
      ).resolves.toMatchObject({ handle: "alice.test" });
      vi.useRealTimers();
    },
    PROCESS_HOOK_MS
  );
});
