import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { fileURLToPath } from "node:url";
import * as v from "valibot";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { REFERENCE_HOST } from "../engines/reference";
import { createTerrarium, type Account, type Terrarium } from "../terrarium";

/**
 * The reference PDS is what bsky.social runs, so an account on it behaves exactly as one there would, and two implementations of spaces can be tested against each other. It has to be a real member of the sandbox: its accounts resolve like any other, are seeded the same way, reach Jetstream, and it reaches everything else in the sandbox at the network's addresses, as it would on the network.
 */

const NOTE = "dev.terrarium.test.note";
const BUILT = existsSync(
  fileURLToPath(new URL("../../dist/reference-child.mjs", import.meta.url))
);

const documentSchema = v.object({
  alsoKnownAs: v.array(v.string()),
  verificationMethod: v.array(v.object({ id: v.string() })),
  service: v.array(v.object({ serviceEndpoint: v.string() }))
});

describe("an account on the reference PDS", () => {
  let terrarium: Terrarium;
  let alice: Account;
  let bob: Account;

  const get = async (url: string): Promise<Response> =>
    terrarium.fetch(new Request(url));

  beforeAll(async () => {
    if (!BUILT) {
      throw new Error(
        "dist/reference-child.mjs is missing: build with `vp pack` before testing the reference PDS."
      );
    }

    terrarium = await createTerrarium();
    alice = await terrarium.createAccount({ name: "alice" });
    bob = await terrarium.createAccount({ name: "bob", engine: "reference" });
  }, 120_000);

  afterAll(async () => {
    await terrarium.dispose();
  });

  it("is a did:plc on the reference PDS's host, which it shares, as bsky.social's accounts share theirs", async () => {
    const carol = await terrarium.createAccount({
      name: "carol",
      engine: "reference"
    });
    const document = v.parse(
      documentSchema,
      await (await get(`${terrarium.plcUrl}/${bob.did}`)).json()
    );

    expect(bob).toMatchObject({
      engine: "reference",
      handle: "bob.reference.test",
      endpoint: `https://${REFERENCE_HOST}`
    });
    expect(carol.endpoint).toBe(bob.endpoint);
    expect(document.alsoKnownAs).toEqual(["at://bob.reference.test"]);
    expect(document.service[0]?.serviceEndpoint).toBe(bob.endpoint);
    // The reference PDS makes its accounts' #atproto_kem keys itself, for spaces.
    expect(document.verificationMethod.map(({ id }) => id)).toContain(
      `${bob.did}#atproto_kem`
    );
  });

  it("is seeded like any other account, and read back by anyone", async () => {
    await terrarium.seed("bob", [
      {
        collection: NOTE,
        rkey: "hello",
        record: { text: "from the reference PDS" }
      }
    ]);

    const read = await get(
      `${bob.endpoint}/xrpc/com.atproto.repo.getRecord?repo=${bob.did}&collection=${NOTE}&rkey=hello`
    );

    expect(read.status).toBe(200);
    await expect(read.json()).resolves.toMatchObject({
      value: { text: "from the reference PDS" }
    });
  });

  it("reaches Jetstream, as its relay would carry it", async () => {
    const heard = new Promise<string>((resolve) => {
      const stop = terrarium.jetstream.subscribe(
        { wantedDids: [bob.did], wantedCollections: [NOTE] },
        (event) => {
          if (event.kind === "commit" && event.commit.rkey === "jetstream") {
            stop();
            resolve(event.commit.rkey);
          }
        }
      );
    });

    await terrarium.seed("bob", [
      { collection: NOTE, rkey: "jetstream", record: { text: "heard" } }
    ]);
    await expect(heard).resolves.toBe("jetstream");
  }, 30_000);

  it("finds a Cirrus account in the sandbox at the network's addresses, as it would on the network", async () => {
    const resolved = await get(
      `${bob.endpoint}/xrpc/com.atproto.identity.resolveHandle?handle=${alice.handle}`
    );

    expect(resolved.status).toBe(200);
    await expect(resolved.json()).resolves.toEqual({ did: alice.did });
  });

  // A browser asks for compression, and so does Node's `fetch` on its way to the control API: every consumer of the sandbox's `fetch` reads a body as it is, as a `fetch` of its own would give it, so one still compressed is unreadable, or read twice over.
  it("answers a request that accepts compression with a body that can be read as it is", async () => {
    const metadata = await terrarium.fetch(
      new Request(`${bob.endpoint}/.well-known/oauth-authorization-server`, {
        headers: { "accept-encoding": "gzip, deflate, br, zstd" }
      })
    );

    expect(metadata.headers.get("content-encoding")).toBeNull();
    await expect(metadata.json()).resolves.toMatchObject({
      issuer: bob.endpoint
    });
  });

  it("won't take a handle it can't vouch for itself", async () => {
    await expect(
      terrarium.createAccount({
        name: "site",
        handle: "example.com",
        engine: "reference"
      })
    ).rejects.toThrow(/under \.reference\.test/u);
  });

  // It asks DNS for a handle's `_atproto` record before it tries HTTPS, and takes DNS's answer. Unless the sandbox answers that lookup, bsky.app, which has a real record of its own, resolves to Bluesky's account rather than the sandbox's, and example.com, which it won't fetch over HTTPS, doesn't resolve at all.
  it("finds a Cirrus account at a real domain as the sandbox's, by DNS, even where the domain has an _atproto record of its own", async () => {
    const site = await terrarium.createAccount({
      name: "site",
      handle: "example.com"
    });
    const app = await terrarium.createAccount({
      name: "app",
      handle: "bsky.app"
    });

    for (const account of [site, app]) {
      const resolved = await get(
        `${bob.endpoint}/xrpc/com.atproto.identity.resolveHandle?handle=${account.handle}`
      );

      await expect(resolved.json()).resolves.toEqual({ did: account.did });
    }
  }, 60_000);
});

// A sandbox on this machine's loopback, as `terrarium start` runs by default, is nobody else's: its accounts' passwords are "password", and the reference PDS takes them like any other.
describe("the reference PDS's own port", () => {
  let terrarium: Terrarium;
  let carol: Account;

  beforeAll(async () => {
    terrarium = await createTerrarium({
      listen: true,
      ports: { plc: 26_310, jetstream: 26_320, pds: 26_400 }
    });
    carol = await terrarium.createAccount({
      name: "carol",
      engine: "reference"
    });
  }, 120_000);

  afterAll(async () => {
    await terrarium.dispose();
  });

  it("is on the sandbox's host, and no other address this machine has", async () => {
    const { port } = new URL(carol.local ?? "");
    const elsewhere = [
      "[::1]",
      ...Object.values(networkInterfaces())
        .flat()
        .filter((address) => address?.family === "IPv4" && !address.internal)
        .map((address) => address?.address ?? "")
    ];

    expect(new URL(carol.local ?? "").hostname).toBe("127.0.0.1");
    expect((await fetch(`${carol.local ?? ""}/xrpc/_health`)).status).toBe(200);

    const reached = await Promise.all(
      elsewhere.map(async (address) =>
        fetch(`http://${address}:${port}/xrpc/_health`).then(
          () => address,
          () => undefined
        )
      )
    );

    expect(reached.filter((address) => address !== undefined)).toEqual([]);
  }, 60_000);
});
