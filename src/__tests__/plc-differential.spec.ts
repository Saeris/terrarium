import * as CBOR from "@atcute/cbor";
import * as CID from "@atcute/cid";
import {
  deriveDidFromGenesisOp,
  signOperation,
  signTombstone,
  type Operation,
  type Tombstone,
  type UnsignedOperation
} from "@atcute/did-plc";
import * as official from "@did-plc/lib";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from "vite-plus/test";
import { kemKeyFrom, keyFrom, newKemKey, newKey } from "../keys";
import { createPlc, type Plc } from "../plc";

/**
 * Terrarium's PLC directory, sent the same operations as plc.directory's own code, must accept and refuse the same ones and answer every read the same way. A test that moves an identity between hosts, or recovers it from a bad move, is only as good as the directory it runs against: if this one let through what the real one refuses (or the reverse), such a test would pass here and fail in the world.
 *
 * plc.directory's server (`@did-plc/server`) isn't published as it runs today: npm has only a 0.0.1 from February 2023, before most of the rules below, and the current one is private to its repository and wants Postgres. So the reference here is its rules as published, `@did-plc/lib` 1.0.0 (which operations are valid, who may sign and recover, the recovery window, the DID document), behind a port of the thin server around them: its routes (`routes.ts`), how it stores operations (`db/index.ts`), `If-Match` (`constraints.ts`) and how it answers errors (`error.ts`), from did-method-plc at 9137bfe. Its limits on sizes and counts aren't ported; `plc.spec.ts` holds Terrarium to those.
 */

const START = new Date("2026-12-01T00:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const RECOVERY_WINDOW = 72 * HOUR;

class ServerError extends Error {
  override name = "ServerError";

  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

const json = (
  body: unknown,
  status = 200,
  headers: Record<string, string> = {}
): Response =>
  Response.json(body, {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers }
  });

/** plc.directory's server, around `@did-plc/lib`'s rules, in memory. */
const officialDirectory = (): Plc => {
  const table: official.IndexedOperation[] = [];
  const opsFor = (
    did: string,
    nullifiedToo = false
  ): official.IndexedOperation[] =>
    table
      .filter((op) => op.did === did && (nullifiedToo || !op.nullified))
      .toSorted((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

  const route = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const [, encoded = "", ...rest] = url.pathname.split("/");
    const did = decodeURIComponent(encoded);
    const path = rest.join("/");

    if (request.method === "POST") {
      const op: unknown = JSON.parse(await request.text());

      if (!official.def.opOrTombstone.safeParse(op).success) {
        throw new ServerError(
          400,
          `Not a valid operation: ${JSON.stringify(op)}`
        );
      }

      const proposed = op as official.OpOrTombstone;
      const proposedDate = new Date();
      const ops = opsFor(did);
      const ifMatch = request.headers.get("if-match");

      if (ifMatch !== null) {
        const head = ops.at(-1);

        if (!head) {
          throw new ServerError(412, "DID not registered");
        }

        if (ifMatch !== "*" && ifMatch !== `"${head.cid.toString()}"`) {
          throw new ServerError(
            412,
            "If-Match does not match the most recent operation"
          );
        }
      }

      const { nullified } = await official.assureValidNextOp(
        did,
        ops,
        proposed,
        proposedDate
      );
      const { cid } = await official.getLastOpWithCid([proposed]);

      for (const row of table) {
        if (row.did === did && nullified.some((each) => each.equals(row.cid))) {
          row.nullified = true;
        }
      }

      table.push({
        did,
        operation: proposed,
        cid,
        nullified: false,
        createdAt: proposedDate
      });

      return new Response("OK", {
        headers: { "content-type": "text/plain; charset=utf-8" }
      });
    }

    if (!/^did:plc:[a-z2-7]{24}$/.test(did)) {
      throw new ServerError(
        400,
        `Resolution of non-PLC DIDs not supported: ${did}`
      );
    }

    const live = opsFor(did);
    const last = live.at(-1);

    if (!last) {
      throw new ServerError(404, `DID not registered: ${did}`);
    }

    const etag = { etag: `"${last.cid.toString()}"` };

    switch (path) {
      case "":
      case "data": {
        const data = official.opToData(did, last.operation);

        if (data === null) {
          throw new ServerError(404, `DID not available: ${did}`);
        }

        return path === "data"
          ? json(data, 200, etag)
          : Response.json(official.formatDidDoc(data), {
              headers: {
                "content-type": "application/did+ld+json; charset=utf-8",
                ...etag
              }
            });
      }
      case "log": {
        return json(live.map((op) => op.operation));
      }
      case "log/last": {
        return json(last.operation, 200, etag);
      }
      default: {
        return json(
          opsFor(did, true).map((op) => ({
            ...op,
            cid: op.cid.toString(),
            createdAt: op.createdAt.toISOString()
          }))
        );
      }
    }
  };

  return {
    async fetch(request) {
      try {
        return await route(request);
      } catch (error) {
        if (error instanceof ServerError) {
          return json({ message: error.message }, error.status);
        }

        // The body parser's refusals and `@did-plc/lib`'s are both a 400 with their message.
        if (error instanceof SyntaxError || official.PlcError.is(error)) {
          return json({ message: error.message }, 400);
        }

        throw error;
      }
    }
  };
};

/** What a client can see of an answer. */
const seen = async (response: Response) => {
  const type = response.headers.get("content-type");

  return {
    status: response.status,
    type,
    etag: response.headers.get("etag"),
    body: type?.startsWith("text/plain")
      ? await response.text()
      : await response.json()
  };
};

/** Both directories, sent the same requests; each answer must be the same from both. */
const directories = async () => {
  const terrarium = await createPlc();
  const reference = officialDirectory();

  const ask = async (request: () => Request) => {
    const ours = await seen(await terrarium.fetch(request()));

    expect(ours).toEqual(await seen(await reference.fetch(request())));

    return ours;
  };

  return {
    /** Submits an operation, a second after the last, as one would come in over the network. Gives the status both answered. */
    async post(
      did: string,
      body: unknown,
      headers: Record<string, string> = {}
    ): Promise<number> {
      vi.setSystemTime(Date.now() + 1000);

      const { status } = await ask(
        () =>
          new Request(`https://plc.directory/${did}`, {
            method: "POST",
            headers: { "content-type": "application/json", ...headers },
            body: typeof body === "string" ? body : JSON.stringify(body)
          })
      );

      return status;
    },
    /** Every read plc.directory has for a DID, compared. */
    async reads(did: string): Promise<void> {
      for (const route of ["", "/data", "/log", "/log/last", "/log/audit"]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one read after another keeps a mismatch's report readable.
        await ask(() => new Request(`https://plc.directory/${did}${route}`));
      }
    },
    async get(path: string) {
      return ask(() => new Request(`https://plc.directory/${path}`));
    }
  };
};

const cidOf = async (op: object): Promise<string> =>
  CID.toString(await CID.create(CID.CODEC_DCBOR, CBOR.encode(op)));

interface Party {
  readonly key: Awaited<ReturnType<typeof keyFrom>>;
  readonly id: `did:key:${string}`;
}

/** Someone holding a key: an account's host, its owner, a stranger. */
const party = async (): Promise<Party> => {
  const key = await keyFrom(await newKey());

  return { key, id: await key.exportPublicKey("did") };
};

/** A DID controlled by `rotation`, highest priority first, hosted at `pds`. */
const genesis = async (
  rotation: readonly [Party, ...Party[]],
  pds = "https://old-host.test"
): Promise<{ did: string; op: Operation; unsigned: UnsignedOperation }> => {
  const [signer] = rotation;
  const unsigned: UnsignedOperation = {
    type: "plc_operation",
    prev: null,
    alsoKnownAs: ["at://group.test"],
    rotationKeys: rotation.map(({ id }) => id),
    verificationMethods: { atproto: (await party()).id },
    services: {
      atproto_pds: { type: "AtprotoPersonalDataServer", endpoint: pds }
    }
  };
  const op = await signOperation(unsigned, signer.key);

  return { did: await deriveDidFromGenesisOp(op), op, unsigned };
};

/** An update after `prev`, changing `fields`, signed by `by`. */
const update = async (
  prev: Operation | Tombstone,
  base: UnsignedOperation,
  by: Party,
  fields: Partial<UnsignedOperation> = {}
): Promise<Operation> =>
  signOperation({ ...base, ...fields, prev: await cidOf(prev) }, by.key);

describe("terrarium's PLC directory, beside plc.directory's own code", () => {
  beforeEach(() => {
    // Only the clock: each directory stamps an operation with `new Date()`, and the recovery window is measured between those stamps.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("registers an identity and serves the same document, data and logs for it", async () => {
    const plc = await directories();
    const host = await party();
    const kem = await kemKeyFrom(await newKemKey());
    const { did, op, unsigned } = await genesis([host]);
    // A P-256 key beside the secp256k1 one, as an account's `#atproto_kem` is: the document's `@context` names each kind.
    const withKem = await signOperation(
      {
        ...unsigned,
        verificationMethods: {
          ...unsigned.verificationMethods,
          atproto_kem: await kem.exportPublicKey("did")
        }
      },
      host.key
    );
    const kemDid = await deriveDidFromGenesisOp(withKem);

    await expect(plc.post(did, op)).resolves.toBe(200);
    await expect(plc.post(kemDid, withKem)).resolves.toBe(200);
    await plc.reads(did);
    await plc.reads(kemDid);
  });

  it("lets the rotation key update the identity", async () => {
    const plc = await directories();
    const host = await party();
    const { did, op, unsigned } = await genesis([host]);

    await plc.post(did, op);

    await expect(
      plc.post(
        did,
        await update(op, unsigned, host, { alsoKnownAs: ["at://renamed.test"] })
      )
    ).resolves.toBe(200);
    await plc.reads(did);
  });

  it("hands an identity to a new host, after which only the new host's key can change it", async () => {
    const plc = await directories();
    const oldHost = await party();
    const newHost = await party();
    const newSigningKey = await party();
    const { did, op, unsigned } = await genesis([oldHost]);

    await plc.post(did, op);

    // The move: the old host signs over rotation, signing key and endpoint in one operation, as a host-to-host move does.
    const moved: UnsignedOperation = {
      ...unsigned,
      rotationKeys: [newHost.id],
      verificationMethods: { atproto: newSigningKey.id },
      services: {
        atproto_pds: {
          type: "AtprotoPersonalDataServer",
          endpoint: "https://new-host.test"
        }
      }
    };
    const move = await update(op, moved, oldHost);

    await expect(plc.post(did, move)).resolves.toBe(200);
    await plc.reads(did);

    // The old host's key is no longer one of the identity's, so it can't take it back.
    await expect(
      plc.post(
        did,
        await update(move, unsigned, oldHost, {
          alsoKnownAs: ["at://stolen.test"]
        })
      )
    ).resolves.toBe(400);
    await expect(
      plc.post(
        did,
        await update(move, moved, newHost, { alsoKnownAs: ["at://moved.test"] })
      )
    ).resolves.toBe(200);
    await plc.reads(did);
  });

  it("refuses an update signed by a key that was never a rotation key, or built on the wrong operation", async () => {
    const plc = await directories();
    const host = await party();
    const stranger = await party();
    const { did, op, unsigned } = await genesis([host]);

    await plc.post(did, op);

    await expect(
      plc.post(did, await update(op, unsigned, stranger))
    ).resolves.toBe(400);
    // A `prev` that isn't in this DID's history.
    await expect(
      plc.post(
        did,
        await signOperation(
          { ...unsigned, prev: await cidOf({ not: "an operation here" }) },
          host.key
        )
      )
    ).resolves.toBe(400);
    // No `prev` at all: a second genesis.
    await expect(
      plc.post(
        did,
        await signOperation({ ...unsigned, alsoKnownAs: [] }, host.key)
      )
    ).resolves.toBe(400);
    await plc.reads(did);
  });

  it("lets a higher-priority key undo a lower one's operations within 72 hours, nullifying them", async () => {
    const plc = await directories();
    const owner = await party();
    const host = await party();
    const thief = await party();
    const { did, op, unsigned } = await genesis([owner, host]);

    await plc.post(did, op);

    // A bad move by the host: it hands the identity to someone else, then that someone builds on it.
    const bad = await update(op, unsigned, host, { rotationKeys: [thief.id] });

    await expect(plc.post(did, bad)).resolves.toBe(200);
    await expect(
      plc.post(
        did,
        await update(bad, unsigned, thief, { rotationKeys: [thief.id] })
      )
    ).resolves.toBe(200);

    vi.setSystemTime(Date.now() + 71 * HOUR);

    // The owner's key outranks the host's, which signed the first of them, so its fork from before the move wins.
    await expect(
      plc.post(
        did,
        await update(op, unsigned, owner, {
          alsoKnownAs: ["at://recovered.test"]
        })
      )
    ).resolves.toBe(200);
    await plc.reads(did);
  });

  it("recovers even a move that left no rotation keys at all", async () => {
    const plc = await directories();
    const owner = await party();
    const host = await party();
    const { did, op, unsigned } = await genesis([owner, host]);

    await plc.post(did, op);

    // plc.directory takes this: nobody can sign after it, save a higher-priority key undoing it in time.
    const locked = await update(op, unsigned, host, { rotationKeys: [] });

    await expect(plc.post(did, locked)).resolves.toBe(200);
    await expect(
      plc.post(did, await update(locked, unsigned, host))
    ).resolves.toBe(400);
    await expect(
      plc.post(did, await update(op, unsigned, owner))
    ).resolves.toBe(200);
    await plc.reads(did);
  });

  it("refuses the same undoing by a key of equal or lower priority", async () => {
    const plc = await directories();
    const owner = await party();
    const host = await party();
    const { did, op, unsigned } = await genesis([owner, host]);

    await plc.post(did, op);

    const byOwner = await update(op, unsigned, owner, {
      alsoKnownAs: ["at://owner.test"]
    });

    await expect(plc.post(did, byOwner)).resolves.toBe(200);
    // The host is below the owner, who signed what it would undo.
    await expect(plc.post(did, await update(op, unsigned, host))).resolves.toBe(
      400
    );
    // Nor may the owner undo its own operation: no key outranks itself.
    await expect(
      plc.post(did, await update(op, unsigned, owner))
    ).resolves.toBe(400);
    await plc.reads(did);
  });

  it("closes the recovery window 72 hours after the first operation it would undo", async () => {
    const plc = await directories();
    const owner = await party();
    const host = await party();
    const { did, op, unsigned } = await genesis([owner, host]);

    await plc.post(did, op);
    await plc.post(
      did,
      await update(op, unsigned, host, { alsoKnownAs: ["at://bad.test"] })
    );

    const late = await update(op, unsigned, owner, {
      alsoKnownAs: ["at://late.test"]
    });

    // `post` lets a second pass first: this lands a millisecond after the window.
    vi.setSystemTime(Date.now() + RECOVERY_WINDOW - 1000 + 1);
    await expect(plc.post(did, late)).resolves.toBe(400);
    await plc.reads(did);
  });

  it("still takes a recovery at the window's last millisecond", async () => {
    const plc = await directories();
    const owner = await party();
    const host = await party();
    const { did, op, unsigned } = await genesis([owner, host]);

    await plc.post(did, op);
    await plc.post(
      did,
      await update(op, unsigned, host, { alsoKnownAs: ["at://bad.test"] })
    );
    vi.setSystemTime(Date.now() + RECOVERY_WINDOW - 1000);
    await expect(
      plc.post(did, await update(op, unsigned, owner))
    ).resolves.toBe(200);
    await plc.reads(did);
  });

  it("deactivates a tombstoned identity, which only a recovery in time can bring back", async () => {
    const plc = await directories();
    const owner = await party();
    const host = await party();
    const { did, op, unsigned } = await genesis([owner, host]);

    await plc.post(did, op);

    const tombstone = await signTombstone(
      { type: "plc_tombstone", prev: await cidOf(op) },
      host.key
    );

    await expect(plc.post(did, tombstone)).resolves.toBe(200);
    // Its document and data are gone (404), its log ends in the tombstone.
    await plc.reads(did);
    // Nothing may follow a tombstone.
    await expect(
      plc.post(did, await update(tombstone, unsigned, owner))
    ).resolves.toBe(400);
    await expect(
      plc.post(did, await update(op, unsigned, owner))
    ).resolves.toBe(200);
    await plc.reads(did);
  });

  it("refuses a legacy `create` operation, which only old DIDs' logs may hold", async () => {
    const plc = await directories();
    const host = await party();
    const unsigned = {
      type: "create",
      signingKey: host.id,
      recoveryKey: host.id,
      handle: "legacy.test",
      service: "https://old-host.test",
      prev: null
    };
    const create = {
      ...unsigned,
      sig: Buffer.from(await host.key.sign(CBOR.encode(unsigned))).toString(
        "base64url"
      )
    };
    const did = await deriveDidFromGenesisOp(create as never);

    await expect(plc.post(did, create)).resolves.toBe(400);
    await plc.get(did);
  });

  it("refuses malformed operations and bodies", async () => {
    const plc = await directories();
    const host = await party();
    const { did, op, unsigned } = await genesis([host]);
    const { sig: _, ...unsignedOp } = op;

    await expect(plc.post(did, unsignedOp)).resolves.toBe(400);
    await expect(plc.post(did, { ...op, rotationKeys: host.id })).resolves.toBe(
      400
    );
    // A field plc.directory doesn't know, even signed.
    await expect(
      plc.post(
        did,
        await signOperation(
          { ...unsigned, note: "hi" } as UnsignedOperation,
          host.key
        )
      )
    ).resolves.toBe(400);
    await expect(
      plc.post(
        did,
        await signOperation(
          { ...unsigned, verificationMethods: [host.id] } as never,
          host.key
        )
      )
    ).resolves.toBe(400);
    await expect(plc.post(did, "{ not json")).resolves.toBe(400);
    await expect(plc.post(did, [op])).resolves.toBe(400);
    await plc.get(did);
  });

  it("answers for DIDs it can't hold, or doesn't", async () => {
    const plc = await directories();
    const { did } = await genesis([await party()]);

    await expect(plc.get(did)).resolves.toMatchObject({ status: 404 });
    await expect(plc.get(`${did}/log/audit`)).resolves.toMatchObject({
      status: 404
    });
    await expect(plc.get("did:plc:nobodyhere")).resolves.toMatchObject({
      status: 400
    });
    await expect(plc.get("did:web:example.com/data")).resolves.toMatchObject({
      status: 400
    });
  });

  it("refuses an operation whose `If-Match` isn't the DID's latest", async () => {
    const plc = await directories();
    const host = await party();
    const { did, op, unsigned } = await genesis([host]);

    // `If-Match: *` asks that the DID exist already.
    await expect(plc.post(did, op, { "if-match": "*" })).resolves.toBe(412);
    await plc.post(did, op);

    const first = await update(op, unsigned, host, {
      alsoKnownAs: ["at://first.test"]
    });

    await expect(
      plc.post(did, first, { "if-match": `"${await cidOf(op)}"` })
    ).resolves.toBe(200);
    // Built on a stale read: the sender saw `op` as the latest, which it no longer is.
    await expect(
      plc.post(did, await update(first, unsigned, host), {
        "if-match": `"${await cidOf(op)}"`
      })
    ).resolves.toBe(412);
    await expect(
      plc.post(did, await update(first, unsigned, host), {
        "if-match": "*"
      })
    ).resolves.toBe(200);
    await plc.reads(did);
  });
});
