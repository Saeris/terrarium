import {
  deriveDidFromGenesisOp,
  signOperation,
  type Operation,
  type UnsignedOperation
} from "@atcute/did-plc";
import * as CBOR from "@atcute/cbor";
import * as CID from "@atcute/cid";
import { describe, expect, it, vi } from "vite-plus/test";
import { keyFrom, newKey } from "../keys";
import { createPlc } from "../plc";

/**
 * Terrarium's PLC directory has to hold identities to the same rules `plc.directory` does. If it accepted anything, a test of what happens when an identity changes, or of who may change it, would prove nothing.
 */

const URL_BASE = "http://plc.test";

const post = (did: string, op: unknown): Request =>
  new Request(`${URL_BASE}/${did}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(op)
  });

/** A refusal as plc.directory answers it. */
const refused = (
  message: string
): { status: number; body: { message: string } } => ({
  status: 400,
  body: { message }
});

const cidOf = async (op: Operation): Promise<string> =>
  CID.toString(await CID.create(CID.CODEC_DCBOR, CBOR.encode(op)));

const identity = async (): Promise<{
  did: string;
  genesis: Operation;
  rotationKey: string;
  unsigned: UnsignedOperation;
}> => {
  const rotationKey = await newKey();
  const unsigned: UnsignedOperation = {
    type: "plc_operation",
    prev: null,
    alsoKnownAs: ["at://alice.test"],
    rotationKeys: [await (await keyFrom(rotationKey)).exportPublicKey("did")],
    verificationMethods: {
      atproto: await (await keyFrom(await newKey())).exportPublicKey("did")
    },
    services: {
      atproto_pds: {
        type: "AtprotoPersonalDataServer",
        endpoint: "http://pds.alice.test"
      }
    }
  };
  const genesis = await signOperation(unsigned, await keyFrom(rotationKey));

  return {
    did: await deriveDidFromGenesisOp(genesis),
    genesis,
    rotationKey,
    unsigned
  };
};

describe("terrarium's PLC directory", () => {
  it("registers a DID and serves its document, as plc.directory does", async () => {
    const plc = await createPlc();
    const { did, genesis } = await identity();

    expect((await plc.fetch(post(did, genesis))).status).toBe(200);

    const document = await (
      await plc.fetch(new Request(`${URL_BASE}/${did}`))
    ).json();

    expect(document).toMatchObject({
      id: did,
      alsoKnownAs: ["at://alice.test"],
      service: [
        {
          id: "#atproto_pds",
          type: "AtprotoPersonalDataServer",
          serviceEndpoint: "http://pds.alice.test"
        }
      ]
    });
  });

  it("refuses a genesis operation filed under a DID it doesn't hash to", async () => {
    const plc = await createPlc();
    const { genesis } = await identity();
    const other = await identity();

    expect((await plc.fetch(post(other.did, genesis))).status).toBe(400);
  });

  it("lets the rotation key change the identity, and nobody else", async () => {
    const plc = await createPlc();
    const { did, genesis, rotationKey, unsigned } = await identity();

    await plc.fetch(post(did, genesis));

    const moved = {
      ...unsigned,
      prev: await cidOf(genesis),
      alsoKnownAs: ["at://alice-renamed.test"]
    };
    const forged = await signOperation(moved, await keyFrom(await newKey()));

    expect((await plc.fetch(post(did, forged))).status).toBe(400);
    expect(
      (
        await plc.fetch(
          post(did, await signOperation(moved, await keyFrom(rotationKey)))
        )
      ).status
    ).toBe(200);
    await expect(
      (await plc.fetch(new Request(`${URL_BASE}/${did}`))).json()
    ).resolves.toMatchObject({ alsoKnownAs: ["at://alice-renamed.test"] });
  });

  // plc.directory's server checks these before its rules see an operation (its `constraints.ts`), so `plc-differential.spec.ts`, which compares against the rules, can't.
  it("holds an operation to plc.directory's limits, and says so in its words", async () => {
    const plc = await createPlc();
    const { did, genesis, rotationKey, unsigned } = await identity();

    await plc.fetch(post(did, genesis));

    const prev = await cidOf(genesis);
    const refusal = async (fields: Partial<UnsignedOperation>) => {
      const response = await plc.fetch(
        post(
          did,
          await signOperation(
            { ...unsigned, prev, ...fields },
            await keyFrom(rotationKey)
          )
        )
      );

      return { status: response.status, body: await response.json() };
    };

    await expect(
      refusal({ alsoKnownAs: [`at://${"a".repeat(4000)}`] })
    ).resolves.toEqual(
      refused("Operation too large (4000 bytes maximum in cbor encoding)")
    );
    await expect(
      refusal({
        alsoKnownAs: Array.from({ length: 11 }, (_, i) => `at://${i}.test`)
      })
    ).resolves.toEqual(refused("To many alsoKnownAs entries (max 10)"));
    await expect(
      refusal({ rotationKeys: ["did:key:zNotAKey"] })
    ).resolves.toEqual(refused("Invalid rotationKey: did:key:zNotAKey"));
    await expect(
      refusal({
        verificationMethods: { atproto: "not-a-did-key" as `did:key:${string}` }
      })
    ).resolves.toEqual(
      refused("Invalid verificationMethod key: not-a-did-key")
    );
  });

  it("refuses a body over 100kb before reading it, as plc.directory's server does", async () => {
    const plc = await createPlc();
    const { did } = await identity();
    const response = await plc.fetch(
      post(did, { padding: "a".repeat(100 * 1024) })
    );

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({
      message: "request entity too large"
    });
  });

  it("refuses the second of two updates racing on one DID, rather than losing either", async () => {
    const plc = await createPlc();
    const { did, genesis, rotationKey, unsigned } = await identity();

    await plc.fetch(post(did, genesis));

    const prev = await cidOf(genesis);
    const updates = await Promise.all(
      ["at://first.test", "at://second.test"].map(async (aka) =>
        signOperation(
          { ...unsigned, prev, alsoKnownAs: [aka] },
          await keyFrom(rotationKey)
        )
      )
    );
    // Two hosts both building on the same operation: plc.directory takes one, and tells the other it lost, so it can read again and retry.
    const statuses = await Promise.all(
      updates.map(async (op) => (await plc.fetch(post(did, op))).status)
    );

    expect(statuses.toSorted((a, b) => a - b)).toEqual([200, 409]);
  });

  it("pages through every operation, as plc.directory's `/export` does", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T00:00:00.000Z"));

    try {
      const plc = await createPlc();
      const alice = await identity();
      const bob = await identity();

      await plc.fetch(post(alice.did, alice.genesis));
      vi.setSystemTime(new Date("2026-12-01T00:00:01.000Z"));
      await plc.fetch(post(bob.did, bob.genesis));

      const lines = async (query: string): Promise<unknown[]> => {
        const response = await plc.fetch(
          new Request(`${URL_BASE}/export${query}`)
        );

        expect(response.headers.get("content-type")).toBe(
          "application/jsonlines"
        );

        return (await response.text())
          .split("\n")
          .map((line) => JSON.parse(line) as unknown);
      };
      const aliceLine = {
        did: alice.did,
        cid: await cidOf(alice.genesis),
        createdAt: "2026-12-01T00:00:00.000Z",
        operation: alice.genesis
      };
      const bobLine = {
        did: bob.did,
        cid: await cidOf(bob.genesis),
        createdAt: "2026-12-01T00:00:01.000Z",
        operation: bob.genesis
      };

      // The legacy form, after a time, which the reference group host's console reads to find people by handle.
      await expect(lines("?count=1000&after=")).resolves.toEqual([
        { ...aliceLine, nullified: false },
        { ...bobLine, nullified: false }
      ]);
      await expect(lines(`?after=${aliceLine.createdAt}`)).resolves.toEqual([
        { ...bobLine, nullified: false }
      ]);
      // After a `seq`.
      await expect(lines("?after=0")).resolves.toEqual([
        { ...aliceLine, seq: 1, type: "sequenced_op" },
        { ...bobLine, seq: 2, type: "sequenced_op" }
      ]);
      await expect(lines("?after=1&count=5")).resolves.toEqual([
        { ...bobLine, seq: 2, type: "sequenced_op" }
      ]);
      expect(
        (await plc.fetch(new Request(`${URL_BASE}/export?count=0`))).status
      ).toBe(400);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends its root to plc.directory's home page, and lets a page send `If-Match`", async () => {
    const plc = await createPlc();
    const root = await plc.fetch(new Request(`${URL_BASE}/`));
    const preflight = await plc.fetch(
      new Request(`${URL_BASE}/did:plc:${"a".repeat(24)}`, {
        method: "OPTIONS",
        headers: { "access-control-request-headers": "content-type,if-match" }
      })
    );

    expect(root.status).toBe(302);
    expect(root.headers.get("location")).toBe("https://web.plc.directory");
    expect(preflight.headers.get("access-control-allow-headers")).toBe(
      "content-type,if-match"
    );
  });

  it("knows nothing about a DID it never registered", async () => {
    const plc = await createPlc();

    expect(
      (await plc.fetch(new Request(`${URL_BASE}/did:plc:${"a".repeat(24)}`)))
        .status
    ).toBe(404);
  });
});
