import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as v from "valibot";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { kemKeyFrom } from "../keys";
import { createTerrarium, type Account, type Terrarium } from "../terrarium";
import { PROCESS_HOOK_MS } from "./hooks";

/**
 * What an agent or a test needs from the sandbox: make an account when it wants one, fill it with records, and find it all again after a restart. Each account has to be a real identity, resolvable the way any client resolves one, or tests against it prove nothing about the network.
 */

const NOTE = "dev.terrarium.test.note";

const documentSchema = v.object({
  verificationMethod: v.array(
    v.object({ id: v.string(), publicKeyMultibase: v.string() })
  )
});

const stateSchema = v.object({
  accounts: v.array(
    v.object({ name: v.string(), kemKey: v.optional(v.string()) })
  )
});

describe("the sandbox", () => {
  let dir: string;
  let terrarium: Terrarium;
  let alice: Account;

  const get = async (url: string): Promise<Response> =>
    terrarium.fetch(new Request(url));
  /** The #atproto_kem key alice's DID document names. */
  const kemOf = async (): Promise<string | undefined> => {
    const document = v.parse(
      documentSchema,
      await (await get(`${terrarium.plcUrl}/${alice.did}`)).json()
    );

    return document.verificationMethod.find(
      ({ id }) => id === `${alice.did}#atproto_kem`
    )?.publicKeyMultibase;
  };
  /** The public half of the #atproto_kem key the sandbox keeps for alice. */
  const stored = async (): Promise<string | undefined> => {
    const state = v.parse(
      stateSchema,
      JSON.parse(await readFile(join(dir, "terrarium.json"), "utf8"))
    );
    const key = state.accounts.find(({ name }) => name === "alice")?.kemKey;

    return key === undefined
      ? undefined
      : (await (await kemKeyFrom(key)).exportPublicKey("did")).slice(
          "did:key:".length
        );
  };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "terrarium-"));
    terrarium = await createTerrarium({ dir });
    alice = await terrarium.createAccount({ name: "alice" });
  }, PROCESS_HOOK_MS);

  afterAll(async () => {
    await terrarium.dispose();
    await rm(dir, { recursive: true, force: true });
  }, PROCESS_HOOK_MS);

  it("makes an account that resolves like any other: its did:plc names its handle and its own PDS", async () => {
    const document = await (
      await get(`${terrarium.plcUrl}/${alice.did}`)
    ).json();

    expect(alice.did).toMatch(/^did:plc:/u);
    expect(document).toMatchObject({
      alsoKnownAs: ["at://alice.test"],
      service: [{ serviceEndpoint: alice.endpoint }]
    });

    const described = await get(
      `${alice.endpoint}/xrpc/com.atproto.repo.describeRepo?repo=${alice.did}`
    );

    await expect(described.json()).resolves.toMatchObject({
      did: alice.did,
      handle: "alice.test"
    });
  });

  it("gives each account its own PDS, as Cirrus is single-user", async () => {
    const bob = await terrarium.createAccount({ name: "bob" });

    expect(bob.endpoint).not.toBe(alice.endpoint);
    expect(terrarium.accounts().map(({ name }) => name)).toEqual([
      "alice",
      "bob"
    ]);
  }, 60_000);

  it("seeds records that anyone can read back, more than one batch's worth", async () => {
    const records = Array.from({ length: 205 }, (_, index) => ({
      collection: NOTE,
      rkey: `note-${String(index).padStart(3, "0")}`,
      record: { text: `note ${String(index)}` }
    }));

    await expect(terrarium.seed("alice", records)).resolves.toHaveLength(205);

    const read = await get(
      `${alice.endpoint}/xrpc/com.atproto.repo.getRecord?repo=${alice.did}&collection=${NOTE}&rkey=note-204`
    );

    await expect(read.json()).resolves.toMatchObject({
      value: { $type: NOTE, text: "note 204" }
    });
  }, 60_000);

  it("replaces records a seed names again, so a fixture can be changed and re-applied", async () => {
    await terrarium.seed("alice", [
      { collection: NOTE, rkey: "note-000", record: { text: "changed" } },
      { collection: NOTE, rkey: "brand-new", record: { text: "added" } }
    ]);

    const read = async (rkey: string): Promise<unknown> =>
      (
        await get(
          `${alice.endpoint}/xrpc/com.atproto.repo.getRecord?repo=${alice.did}&collection=${NOTE}&rkey=${rkey}`
        )
      ).json();

    await expect(read("note-000")).resolves.toMatchObject({
      value: { text: "changed" }
    });
    await expect(read("brand-new")).resolves.toMatchObject({
      value: { text: "added" }
    });
  }, 60_000);

  it("refuses to reach anything outside it", async () => {
    expect((await get("https://bsky.social/xrpc/_health")).status).toBe(502);
  });

  it("is a fetch a client can be handed as it is: called unbound with a URL and options, its sender still in the log", async () => {
    // As a client that takes a custom fetch keeps it and calls it, detached from the sandbox.
    const { fetch } = terrarium;
    const url = `${alice.endpoint}/xrpc/com.atproto.repo.describeRepo?repo=${alice.did}`;
    const sentBy = async (from: string): Promise<number> =>
      (await terrarium.events.list({ kinds: ["request"], limit: 200 })).filter(
        (event) => event.from === from
      ).length;

    expect((await fetch(url)).status).toBe(200);
    expect(
      (await fetch(url, { method: "GET", from: "test:unbound" })).status
    ).toBe(200);
    // And the shape the interceptors already call it with: a request, and who sent it.
    expect(
      (await terrarium.fetch(new Request(url), { from: "test:request" })).status
    ).toBe(200);

    await expect(sentBy("test:unbound")).resolves.toBe(1);
    await expect(sentBy("test:request")).resolves.toBe(1);
  });

  it("won't make two accounts with one name", async () => {
    await expect(terrarium.createAccount({ name: "alice" })).rejects.toThrow(
      /already/u
    );
  });

  // An app that finds its main account by a real handle, such as a catalog at `example.com`, has to find the sandbox's account there instead, without being configured to: so the sandbox answers that handle's lookups, and claims nothing else at the domain.
  it("takes a real domain as a handle, and answers only that handle's lookups", async () => {
    const site = await terrarium.createAccount({
      name: "site",
      handle: "Example.com"
    });

    expect(site.handle).toBe("example.com");
    expect(terrarium.owns("https://example.com/.well-known/atproto-did")).toBe(
      true
    );
    expect(terrarium.owns("https://example.com/")).toBe(false);
    expect(
      terrarium.owns("https://www.example.com/.well-known/atproto-did")
    ).toBe(false);
    await expect(
      (await get("https://example.com/.well-known/atproto-did")).text()
    ).resolves.toBe(site.did);
    await expect(
      (
        await get(
          "https://cloudflare-dns.com/dns-query?name=_atproto.example.com&type=TXT"
        )
      ).json()
    ).resolves.toMatchObject({ Answer: [{ data: `"did=${site.did}"` }] });
  }, 60_000);

  it("won't give two accounts one handle, or take something that isn't one", async () => {
    await expect(
      terrarium.createAccount({ name: "imposter", handle: "example.com" })
    ).rejects.toThrow(/site already has the handle example\.com/u);
    await expect(
      terrarium.createAccount({ name: "nope", handle: "not a handle" })
    ).rejects.toThrow(/domain name/u);
  });

  // A PDS finds a lexicon by its domain's `_lexicon` TXT record, then in the repo of the DID it names. One record names one DID, so one account publishes each domain's lexicons, and a restart that forgot which would leave every space type its app asks for unresolved.
  it("publishes lexicons from an account, where a PDS looks them up, and keeps them through a restart", async () => {
    const room = {
      lexicon: 1,
      id: "dev.terrarium.test.room",
      defs: { main: { type: "space", key: "any", collections: [NOTE] } }
    } as const;
    const lookup = async (): Promise<unknown> =>
      (
        await get(
          "https://mozilla.cloudflare-dns.com/dns-query?name=_lexicon.test.terrarium.dev&type=TXT"
        )
      ).json();

    await terrarium.publishLexicons("alice", [room]);

    await expect(lookup()).resolves.toMatchObject({
      Status: 0,
      Answer: [{ data: `"did=${alice.did}"` }]
    });
    await expect(
      (
        await get(
          `${alice.endpoint}/xrpc/com.atproto.repo.getRecord?repo=${alice.did}&collection=com.atproto.lexicon.schema&rkey=${room.id}`
        )
      ).json()
    ).resolves.toMatchObject({ value: room });
    await expect(
      terrarium.publishLexicons("bob", [
        { ...room, id: "dev.terrarium.test.other" }
      ])
    ).rejects.toThrow(
      /alice already publishes test\.terrarium\.dev's lexicons/u
    );
    // A domain nobody publishes isn't the sandbox's to answer.
    expect(
      terrarium.owns(
        "https://mozilla.cloudflare-dns.com/dns-query?name=_lexicon.example.org&type=TXT"
      )
    ).toBe(false);

    await terrarium.dispose();
    terrarium = await createTerrarium({ dir });

    await expect(lookup()).resolves.toMatchObject({
      Answer: [{ data: `"did=${alice.did}"` }]
    });
  }, 60_000);

  it("comes back after a restart with the same identities and records", async () => {
    await terrarium.dispose();
    terrarium = await createTerrarium({ dir });

    expect(terrarium.account("alice")).toEqual(alice);

    const read = await get(
      `${alice.endpoint}/xrpc/com.atproto.repo.getRecord?repo=${alice.did}&collection=${NOTE}&rkey=note-000`
    );
    const resolved = await get(`${terrarium.plcUrl}/${alice.did}`);

    expect(read.status).toBe(200);
    expect(resolved.status).toBe(200);
  }, 60_000);

  it("names each account's #atproto_kem key in its DID document, which its spaces are verified against", async () => {
    const published = await kemOf();

    expect(published).toBeDefined();
    await expect(stored()).resolves.toBe(published);
  });

  it("gives an account made before spaces a #atproto_kem key when it starts, keeping its DID", async () => {
    await terrarium.dispose();

    const file = join(dir, "terrarium.json");
    const state = JSON.parse(await readFile(file, "utf8")) as {
      accounts: Record<string, unknown>[];
    };

    for (const account of state.accounts) {
      delete account["kemKey"];
    }

    await writeFile(file, JSON.stringify(state));
    terrarium = await createTerrarium({ dir });

    const restarted = v.parse(
      stateSchema,
      JSON.parse(await readFile(file, "utf8"))
    );
    const kemKey = restarted.accounts.find(
      ({ name }) => name === "alice"
    )?.kemKey;
    const document = v.parse(
      documentSchema,
      await (await get(`${terrarium.plcUrl}/${alice.did}`)).json()
    );

    expect(terrarium.account("alice")?.did).toBe(alice.did);
    expect(kemKey).toBeDefined();
    expect(
      document.verificationMethod.find(
        ({ id }) => id === `${alice.did}#atproto_kem`
      )?.publicKeyMultibase
    ).toBe(
      (await (await kemKeyFrom(kemKey ?? "")).exportPublicKey("did")).slice(
        "did:key:".length
      )
    );
  }, 60_000);
});

describe("a sandbox kept in a directory", () => {
  let dir: string;
  let terrarium: Terrarium | undefined;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "terrarium-"));
  });

  afterAll(async () => {
    await terrarium?.dispose();
    await rm(dir, { recursive: true, force: true });
  }, PROCESS_HOOK_MS);

  // A test suite's setup makes its accounts at once, and each one saves the sandbox's state as it's made: if two of those saves get in each other's way, the setup fails before any test runs, or a restart loses an account whose DID the PLC directory still has.
  it("keeps every account made at once, through a restart", async () => {
    const names = ["ana", "ben", "cal", "dee", "eli", "fay", "gus", "hana"];

    terrarium = await createTerrarium({ dir });
    await Promise.all(
      names.map(async (name) => terrarium?.createAccount({ name }))
    );
    await terrarium.dispose();
    terrarium = await createTerrarium({ dir });

    expect(terrarium.accounts().map(({ name }) => name)).toEqual(
      expect.arrayContaining(names)
    );
    expect(terrarium.accounts()).toHaveLength(names.length);
  }, 120_000);
});
