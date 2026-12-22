import type { ChildProcess } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { existsSync } from "node:fs";
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@atcute/client";
import {
  CompositeDidDocumentResolver,
  PlcDidDocumentResolver
} from "@atcute/identity-resolver";
import type { Did, Nsid, SpaceRef } from "@atcute/lexicons/syntax";
import {
  delegationTokenProviderFromClient,
  XrpcSpaceCredentialResolver
} from "@atcute/space-client/credentials";
import { SpaceAccessDeniedError } from "@atcute/space-client/errors";
import { SpaceReader } from "@atcute/space-client/reader";
import * as v from "valibot";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { freePort } from "../free-port";
import { keyFrom, newKey } from "../keys";
import {
  createTerrarium,
  type Account,
  type AccountSession,
  type InProcessAccount,
  type Terrarium
} from "../terrarium";
import { PROCESS_HOOK_MS } from "./hooks";
import { sandboxPorts } from "./ports";

/**
 * Two people on two different hosting providers, each a multi-user PDS, is how most of the network is: an app's cross-server paths (a guest on another server reading a private event with a space credential, sign-up at one provider while the people already there live at another) have to run against the code bsky.social runs on both ends. So a sandbox can run several reference PDSes, and each must be what two operators' servers are: its own process, keys, database, host and handle domain, sharing nothing but the PLC directory and the network. A test here that would pass if two of them were secretly one isn't worth having.
 */

/** A hook or test that starts reference PDSes: the README's figures have a first start take up to 80 s on a saturated machine. */
const REFERENCE_MS = 180_000;

const BUILT = existsSync(
  fileURLToPath(new URL("../../dist/reference-child.mjs", import.meta.url))
);

const NOTE = "dev.terrarium.test.note";

const sessionSchema = v.object({ accessJwt: v.string(), did: v.string() });
const describedSchema = v.object({
  did: v.string(),
  availableUserDomains: v.array(v.string())
});
const plcDataSchema = v.object({
  rotationKeys: v.array(v.string()),
  services: v.object({
    atproto_pds: v.object({ endpoint: v.string() })
  })
});
const errorSchema = v.object({ error: v.string() });
const dohSchema = v.object({
  Answer: v.optional(v.array(v.object({ data: v.string() })))
});

/** Every reference PDS process started from now until `stop`, as Node reports each spawn: as it's made, before it's told what to run, so which are the reference PDS's is asked once they've started. */
const referenceProcesses = (): {
  readonly spawned: readonly ChildProcess[];
  stop(): void;
} => {
  const made: ChildProcess[] = [];
  const record = (message: unknown): void => {
    made.push((message as { process: ChildProcess }).process);
  };

  subscribe("child_process", record);

  return {
    get spawned() {
      return made.filter(({ spawnargs }) =>
        spawnargs.some((arg) => arg.includes("reference-child"))
      );
    },
    stop: () => {
      unsubscribe("child_process", record);
    }
  };
};

/** Sign in at a PDS's host, as an app does: what it answered, and its body. */
const signIn = async (
  terrarium: Terrarium,
  endpoint: string,
  identifier: string,
  password: string
): Promise<{ status: number; body: unknown }> => {
  const response = await terrarium.fetch(
    new Request(`${endpoint}/xrpc/com.atproto.server.createSession`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ identifier, password })
    })
  );

  return { status: response.status, body: await response.json() };
};

const getJson = async (terrarium: Terrarium, url: string): Promise<unknown> =>
  (await terrarium.fetch(new Request(url))).json();

/** What the PLC directory holds for a DID now: its rotation keys and its PDS. */
const plcData = async (
  terrarium: Terrarium,
  did: string
): Promise<v.InferOutput<typeof plcDataSchema>> =>
  v.parse(
    plcDataSchema,
    await getJson(terrarium, `${terrarium.plcUrl}/${did}/data`)
  );

describe("two reference PDSes in one sandbox", () => {
  let processes: ReturnType<typeof referenceProcesses>;
  let terrarium: Terrarium;
  let bob: InProcessAccount;
  let eve: InProcessAccount;

  beforeAll(async () => {
    if (!BUILT) {
      throw new Error(
        "dist/reference-child.mjs is missing: build with `vp pack` before testing the reference PDS."
      );
    }

    processes = referenceProcesses();
    terrarium = await createTerrarium({
      listen: true,
      ports: (await sandboxPorts()).ports
    });
    [bob, eve] = await Promise.all([
      terrarium.createAccount({ name: "bob", engine: "reference" }),
      terrarium.createAccount({ name: "eve", pds: "east" })
    ]);
  }, REFERENCE_MS);

  afterAll(async () => {
    processes.stop();
    await terrarium.dispose();
  }, PROCESS_HOOK_MS);

  it("puts each account at its own PDS's host, under that PDS's handle domain, as its DID document says", async () => {
    expect([bob, eve]).toMatchObject([
      {
        engine: "reference",
        pds: "reference",
        handle: "bob.reference.test",
        endpoint: "https://reference.terrarium.test"
      },
      {
        engine: "reference",
        pds: "east",
        handle: "eve.east.test",
        endpoint: "https://east.terrarium.test"
      }
    ]);
    await expect(
      Promise.all([bob, eve].map(async ({ did }) => plcData(terrarium, did)))
    ).resolves.toMatchObject([
      { services: { atproto_pds: { endpoint: bob.endpoint } } },
      { services: { atproto_pds: { endpoint: eve.endpoint } } }
    ]);
  });

  // A shared database would let either PDS sign either account in, and hold either repo.
  it("signs an account in only at its own PDS, which alone holds its repo", async () => {
    const [atOwn, atOther] = await Promise.all([
      signIn(terrarium, eve.endpoint, eve.handle, eve.password),
      signIn(terrarium, bob.endpoint, eve.handle, eve.password)
    ]);
    const [bobsAtEast, evesAtReference] = await Promise.all([
      getJson(
        terrarium,
        `${eve.endpoint}/xrpc/com.atproto.repo.describeRepo?repo=${bob.did}`
      ),
      getJson(
        terrarium,
        `${bob.endpoint}/xrpc/com.atproto.repo.describeRepo?repo=${eve.did}`
      )
    ]);

    expect(atOwn.status).toBe(200);
    expect(atOther.status).toBe(401);
    expect(v.parse(errorSchema, bobsAtEast).error).toBe("RepoNotFound");
    expect(v.parse(errorSchema, evesAtReference).error).toBe("RepoNotFound");
  });

  // A test's guest on another server gets a client in the same line as anyone else, so its password sign-in, its OAuth approval and a read with nobody signed in must each go to its own PDS: sent to the default one, which has no such account, none of them would work.
  it("signs an account on a named PDS in through its handler, by password and over OAuth, at its own server", async () => {
    const collection = "com.example.note";
    const write = async (
      session: AccountSession,
      text: string
    ): Promise<number> => {
      const { status } = await session.handle(
        "/xrpc/com.atproto.repo.createRecord",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            repo: eve.did,
            collection,
            record: { $type: collection, text }
          })
        }
      );

      return status;
    };

    await using app = await eve.handler({
      scope: `atproto repo:${collection}`
    });

    await expect(write(await eve.handler(), "by password")).resolves.toBe(200);
    await expect(write(app, "by an app")).resolves.toBe(200);

    const listed: unknown = await (
      await terrarium.handler(eve)(
        `/xrpc/com.atproto.repo.listRecords?repo=${eve.did}&collection=${collection}`
      )
    ).json();

    expect(listed).toMatchObject({
      records: expect.arrayContaining([
        expect.objectContaining({
          value: { $type: collection, text: "by password" }
        }),
        expect.objectContaining({
          value: { $type: collection, text: "by an app" }
        })
      ])
    });
  }, 60_000);

  // An app reads `availableUserDomains` to offer a sign-up its handles, and service auth names the PDS by its DID: two operators' servers differ in both.
  it("describes each as a server of its own, offering only its own handle domain", async () => {
    const described = await Promise.all(
      [bob, eve].map(async ({ endpoint }) =>
        v.parse(
          describedSchema,
          await getJson(
            terrarium,
            `${endpoint}/xrpc/com.atproto.server.describeServer`
          )
        )
      )
    );

    expect(described).toEqual([
      {
        did: "did:web:reference.terrarium.test",
        availableUserDomains: [".reference.test"]
      },
      {
        did: "did:web:east.terrarium.test",
        availableUserDomains: [".east.test"]
      }
    ]);
    expect(terrarium.referencePdses()).toMatchObject(
      described.map(({ did }) => ({ did }))
    );
  });

  // Each PDS makes its accounts' DIDs with a rotation key of its own, which is what lets it change their handle or move them later: one key for both would be one operator.
  it("controls each account's DID with its own PDS's rotation key", async () => {
    const [bobs, eves] = await Promise.all(
      [bob, eve].map(async ({ did }) => plcData(terrarium, did))
    );

    expect(bobs?.rotationKeys).toHaveLength(1);
    expect(eves?.rotationKeys).toHaveLength(1);
    expect(bobs?.rotationKeys).not.toEqual(eves?.rotationKeys);
  });

  it("runs each in a process of its own, on a port of its own among the sandbox's PDS ports", async () => {
    const [reference, east] = terrarium.referencePdses();

    expect(processes.spawned).toHaveLength(2);
    expect(new Set(processes.spawned.map(({ pid }) => pid)).size).toBe(2);
    expect([bob.local, eve.local]).toEqual([reference?.local, east?.local]);
    expect(reference?.local).not.toBe(east?.local);
    await expect(
      Promise.all(
        [reference, east].map(
          async (pds) =>
            (await fetch(`${pds?.local ?? ""}/xrpc/_health`)).status
        )
      )
    ).resolves.toEqual([200, 200]);
  });

  // `pds:reference` is what the event log has always called the one reference PDS, and a filter or a test that reads it keeps working.
  it("names each in the event log by its own name", async () => {
    const ready = (
      await terrarium.events.list({ kinds: ["lifecycle"], limit: 1000 })
    )
      .filter(({ data }) => (data as { state?: string }).state === "ready")
      .map(({ from }) => from);

    expect(ready).toEqual(
      expect.arrayContaining(["pds:reference", "pds:east"])
    );
  });

  it("finds an account on the other PDS by its handle, as a server elsewhere on the network would", async () => {
    const [found, foundBack] = await Promise.all([
      getJson(
        terrarium,
        `${bob.endpoint}/xrpc/com.atproto.identity.resolveHandle?handle=${eve.handle}`
      ),
      getJson(
        terrarium,
        `${eve.endpoint}/xrpc/com.atproto.identity.resolveHandle?handle=${bob.handle}`
      )
    ]);

    expect([found, foundBack]).toEqual([{ did: eve.did }, { did: bob.did }]);
  });
});

describe("a reference PDS with no accounts, as an app's sign-up flow finds one", () => {
  let terrarium: Terrarium;
  let bob: Account;

  beforeAll(async () => {
    terrarium = await createTerrarium();
    bob = await terrarium.createAccount({ name: "bob", engine: "reference" });
  }, REFERENCE_MS);

  afterAll(async () => {
    await terrarium.dispose();
  }, PROCESS_HOOK_MS);

  // The app signs someone up the way it would at any provider: over XRPC, with a handle under the domain the PDS offers. Terrarium never hears of the account, so everything after that has to work as it would on the network: the handle resolves, other servers find it, and its writes reach Jetstream.
  it(
    "answers before any account is on it, and takes an account an app makes over XRPC, which the network then finds",
    async () => {
      const west = await terrarium.startReferencePds("west");

      expect(west).toEqual({
        name: "west",
        endpoint: "https://west.terrarium.test",
        did: "did:web:west.terrarium.test",
        handleDomain: "west.test"
      });
      await expect(
        getJson(
          terrarium,
          `${west.endpoint}/xrpc/com.atproto.server.describeServer`
        )
      ).resolves.toMatchObject({
        did: west.did,
        availableUserDomains: [".west.test"]
      });

      const signedUp = await terrarium.fetch(
        new Request(`${west.endpoint}/xrpc/com.atproto.server.createAccount`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            handle: "dana.west.test",
            email: "dana@example.test",
            password: "danas-own-password"
          })
        })
      );

      expect(signedUp.status).toBe(200);

      const { did, accessJwt } = v.parse(sessionSchema, await signedUp.json());

      expect((await plcData(terrarium, did)).services.atproto_pds).toEqual({
        endpoint: west.endpoint
      });
      // By the handle's own host and by DNS, which the PDS answers for its own domain, and by another server, which asks DNS from its own process.
      await expect(
        (
          await terrarium.fetch(
            new Request("https://dana.west.test/.well-known/atproto-did")
          )
        ).text()
      ).resolves.toBe(did);

      const doh =
        "https://cloudflare-dns.com/dns-query?name=_atproto.dana.west.test&type=TXT";

      expect(terrarium.owns(doh)).toBe(true);
      expect(
        v.parse(dohSchema, await getJson(terrarium, doh)).Answer?.[0]?.data
      ).toBe(`"did=${did}"`);
      await expect(
        getJson(
          terrarium,
          `${bob.endpoint}/xrpc/com.atproto.identity.resolveHandle?handle=dana.west.test`
        )
      ).resolves.toEqual({ did });
      // The sandbox lists only the accounts it made, as it lists only the groups it made.
      expect(terrarium.accounts().map(({ name }) => name)).toEqual(["bob"]);

      const heard = new Promise<string>((resolve) => {
        const stop = terrarium.jetstream.subscribe(
          { wantedDids: [did], wantedCollections: [NOTE] },
          (event) => {
            if (event.kind === "commit") {
              stop();
              resolve(event.commit.rkey);
            }
          }
        );
      });
      const written = await terrarium.fetch(
        new Request(`${west.endpoint}/xrpc/com.atproto.repo.createRecord`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${accessJwt}`
          },
          body: JSON.stringify({
            repo: did,
            collection: NOTE,
            rkey: "signed-up",
            record: { $type: NOTE, text: "hello from a new account" }
          })
        })
      );

      expect(written.status).toBe(200);
      await expect(heard).resolves.toBe("signed-up");
    },
    REFERENCE_MS
  );

  it("is listed with the others, and started only once however often it's asked for", async () => {
    const again = await terrarium.startReferencePds("west");

    expect(terrarium.referencePdses().map(({ name }) => name)).toEqual([
      "reference",
      "west"
    ]);
    expect(again).toEqual(terrarium.referencePdses()[1]);
  });
});

describe("a private space between accounts on two reference PDSes", () => {
  const ROOM = "dev.terrarium.test.room";
  let terrarium: Terrarium;
  /** The space's authority, on the default reference PDS. */
  let olive: Account;
  /** A member, on another reference PDS. */
  let milo: Account;
  /** Not a member, on that other PDS too. */
  let nina: Account;
  const tokens = new Map<string, string>();

  const sandboxFetch: typeof fetch = async (input, init) =>
    terrarium.fetch(new Request(input, init));
  const didResolver = new CompositeDidDocumentResolver({
    methods: { plc: new PlcDidDocumentResolver({ fetch: sandboxFetch }) }
  });

  /** Call `nsid` as `account` at its own PDS, with `body`. */
  const call = async (
    account: Account,
    nsid: string,
    body: unknown
  ): Promise<{ status: number; said: unknown }> => {
    const response = await sandboxFetch(`${account.endpoint}/xrpc/${nsid}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokens.get(account.name) ?? ""}`,
        "content-type": "application/json"
      },
      body: JSON.stringify(body)
    });

    const text = await response.text();

    // Some answer with no body at all.
    return {
      status: response.status,
      said: text === "" ? undefined : JSON.parse(text)
    };
  };

  /** A reader of `space` in `as`'s name, by a delegation from their own PDS, as their app makes one. */
  const readerOf = (space: SpaceRef, as: Account): SpaceReader =>
    new SpaceReader({
      space,
      didResolver,
      fetch: sandboxFetch,
      credentialResolver: new XrpcSpaceCredentialResolver({
        didResolver,
        fetch: sandboxFetch,
        delegationTokenProvider: delegationTokenProviderFromClient(
          new Client({
            handler: async (pathname, init) => {
              const headers = new Headers(init.headers);

              headers.set(
                "authorization",
                `Bearer ${tokens.get(as.name) ?? ""}`
              );

              return sandboxFetch(new URL(pathname, as.endpoint), {
                ...init,
                headers
              });
            }
          })
        )
      })
    });

  beforeAll(async () => {
    terrarium = await createTerrarium();
    [olive, milo, nina] = await Promise.all([
      terrarium.createAccount({ name: "olive", engine: "reference" }),
      terrarium.createAccount({ name: "milo", pds: "east" }),
      terrarium.createAccount({ name: "nina", pds: "east" })
    ]);

    await Promise.all(
      [olive, milo, nina].map(async (account) => {
        const { body } = await signIn(
          terrarium,
          account.endpoint,
          account.handle,
          account.password
        );

        tokens.set(account.name, v.parse(sessionSchema, body).accessJwt);
      })
    );
  }, REFERENCE_MS);

  afterAll(async () => {
    await terrarium.dispose();
  }, PROCESS_HOOK_MS);

  // A private event's guest is on another server: the authority's PDS issues their app a credential on the strength of a delegation from the guest's own PDS, whose key it finds through the guest's DID document, and a stranger on that same server is refused.
  it(
    "lets a member on the other PDS read with a credential, and keeps out a non-member there",
    async () => {
      const created = await call(olive, "com.atproto.space.createSpace", {
        spaceType: ROOM,
        policy: { $type: "com.atproto.memberspace.policy" }
      });

      expect(created.status).toBe(200);

      const { space } = v.parse(v.object({ space: v.string() }), created.said);

      await expect(
        call(olive, "com.atproto.memberspace.putMembers", {
          space,
          members: [{ did: milo.did, read: true, write: true }]
        })
      ).resolves.toMatchObject({ status: 200 });

      const written = await call(olive, "com.atproto.space.putRecord", {
        space,
        repo: olive.did,
        collection: NOTE,
        rkey: "invite",
        record: { $type: NOTE, text: "the address, for guests only" }
      });

      expect(written.status).toBe(200);
      await expect(
        readerOf(space as SpaceRef, milo).getRecord(
          olive.did as Did,
          NOTE as Nsid,
          "invite"
        )
      ).resolves.toMatchObject({
        cid: v.parse(v.object({ cid: v.string() }), written.said).cid,
        value: { text: "the address, for guests only" }
      });
      await expect(
        readerOf(space as SpaceRef, nina).getRecord(
          olive.did as Did,
          NOTE as Nsid,
          "invite"
        )
      ).rejects.toBeInstanceOf(SpaceAccessDeniedError);

      // And the member writes back from their own server, which tells the authority, so a reader there finds it.
      await expect(
        call(milo, "com.atproto.space.putRecord", {
          space,
          repo: milo.did,
          collection: NOTE,
          rkey: "reply",
          record: { $type: NOTE, text: "coming" }
        })
      ).resolves.toMatchObject({ status: 200 });
      await expect
        .poll(
          async () =>
            (await readerOf(space as SpaceRef, olive).listWriters()).repos.some(
              (entry) => entry.type === "repo_write" && entry.repo === milo.did
            ),
          { timeout: 15_000 }
        )
        .toBe(true);
      await expect(
        readerOf(space as SpaceRef, olive).getRecord(
          milo.did as Did,
          NOTE as Nsid,
          "reply"
        )
      ).resolves.toMatchObject({ value: { text: "coming" } });
    },
    REFERENCE_MS
  );
});

describe("a sandbox with several reference PDSes, started again from its directory", () => {
  let dir: string;
  let ports: Awaited<ReturnType<typeof sandboxPorts>>["ports"];
  let terrarium: Terrarium | undefined;
  /** The account an app made on the empty PDS, which the sandbox doesn't know. */
  let dana: { did: string; password: string };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "terrarium-reference-pdses-"));
    ({ ports } = await sandboxPorts());
    terrarium = await createTerrarium({ dir, listen: true, ports });
    await Promise.all([
      terrarium.createAccount({ name: "bob", engine: "reference" }),
      terrarium.createAccount({ name: "eve", pds: "east" }),
      terrarium.startReferencePds("west")
    ]);

    const signedUp = await terrarium.fetch(
      new Request(
        "https://west.terrarium.test/xrpc/com.atproto.server.createAccount",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            handle: "dana.west.test",
            email: "dana@example.test",
            password: "danas-own-password"
          })
        }
      )
    );

    dana = {
      did: v.parse(sessionSchema, await signedUp.json()).did,
      password: "danas-own-password"
    };
    await terrarium.seed("eve", [
      { collection: NOTE, rkey: "kept", record: { text: "from before" } }
    ]);
  }, REFERENCE_MS);

  afterAll(async () => {
    await terrarium?.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }, PROCESS_HOOK_MS);

  // A sandbox's directory is its servers as much as its accounts: started again, each reference PDS has to come back at the same address and port with the same keys and database, including one with none of the sandbox's accounts on it, or the people an app signed up there are gone.
  it(
    "brings each back, the empty one too, with its own keys, database and port",
    async () => {
      const before = {
        pdses: terrarium?.referencePdses(),
        accounts: terrarium?.accounts()
      };

      await terrarium?.dispose();
      terrarium = undefined;

      const processes = referenceProcesses();

      try {
        terrarium = await createTerrarium({ dir, listen: true, ports });
      } finally {
        processes.stop();
      }

      const again = terrarium;

      expect(processes.spawned).toHaveLength(3);
      expect(again.referencePdses()).toEqual(before.pdses);
      expect(again.accounts()).toEqual(before.accounts);
      expect(
        ["reference", "reference-pdses/east", "reference-pdses/west"].map(
          (folder) => existsSync(join(dir, folder, "account.sqlite"))
        )
      ).toEqual([true, true, true]);

      const [bob, eve] = again.accounts();
      const signedIn = await Promise.all([
        signIn(again, bob?.endpoint ?? "", bob?.did ?? "", "password"),
        signIn(again, eve?.endpoint ?? "", eve?.did ?? "", "password"),
        signIn(again, "https://west.terrarium.test", dana.did, dana.password)
      ]);

      expect(signedIn.map(({ status }) => status)).toEqual([200, 200, 200]);
      await expect(
        getJson(
          again,
          `${eve?.endpoint ?? ""}/xrpc/com.atproto.repo.getRecord?repo=${eve?.did ?? ""}&collection=${NOTE}&rkey=kept`
        )
      ).resolves.toMatchObject({ value: { text: "from before" } });
      await expect(
        (
          await again.fetch(
            new Request("https://dana.west.test/.well-known/atproto-did")
          )
        ).text()
      ).resolves.toBe(dana.did);
    },
    REFERENCE_MS
  );

  // Its databases and key files are its accounts' sessions, password hashes and signing keys, which other users of a shared machine mustn't be able to read, even copied out of the sandbox's directory.
  it("writes each one's files readable by this user alone", async ({
    skip
  }) => {
    skip(
      process.platform === "win32",
      "Windows has no file modes: who can read a file is its ACL's"
    );

    const entries = await readdir(join(dir, "reference"), {
      recursive: true,
      withFileTypes: true
    });
    const files = entries
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name));
    const modes = await Promise.all(
      files.map(async (file) => (await stat(file)).mode & 0o077)
    );

    expect(files.length).toBeGreaterThan(0);
    expect(files.filter((_, at) => modes[at] !== 0)).toEqual([]);
  });
});

describe("a state directory from a Terrarium with a single reference PDS", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "terrarium-reference-legacy-"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }, PROCESS_HOOK_MS);

  // 0.17.0 kept its one reference PDS as `reference` beside the accounts, its data in the `reference` folder: written here as it wrote it, and read by this Terrarium without anyone touching it.
  it(
    "starts its one reference PDS with its accounts and their data, and keeps its secrets when it next writes the file",
    async () => {
      const first = await createTerrarium({ dir });
      const bob = await first.createAccount({
        name: "bob",
        engine: "reference"
      });

      await first.seed("bob", [
        { collection: NOTE, rkey: "kept", record: { text: "from 0.17.0" } }
      ]);
      await first.dispose();

      const file = join(dir, "terrarium.json");
      const { references, ...rest } = JSON.parse(
        await readFile(file, "utf8")
      ) as { references: { reference: unknown } };

      await writeFile(
        file,
        JSON.stringify({ ...rest, reference: references.reference }, null, 2)
      );

      await using again = await createTerrarium({ dir });

      expect(again.accounts()).toEqual([bob]);
      expect(again.referencePdses().map(({ name }) => name)).toEqual([
        "reference"
      ]);
      expect(
        (await signIn(again, bob.endpoint, bob.handle, bob.password)).status
      ).toBe(200);
      await expect(
        getJson(
          again,
          `${bob.endpoint}/xrpc/com.atproto.repo.getRecord?repo=${bob.did}&collection=${NOTE}&rkey=kept`
        )
      ).resolves.toMatchObject({ value: { text: "from 0.17.0" } });

      // Written again, as the next change writes it, it holds the same PDS by its name.
      await again.createAccount({ name: "alice" });

      const written = JSON.parse(await readFile(file, "utf8")) as Record<
        string,
        unknown
      >;

      expect(written).not.toHaveProperty("reference");
      expect(written).toMatchObject({
        references: { reference: references.reference }
      });
    },
    REFERENCE_MS
  );

  // 0.17.0 started its reference PDS with the sandbox only for an account on it, so one whose first start never got that far (`@atproto/pds` missing, say) didn't stop the sandbox starting again. Its secrets still name the PDS's accounts' rotation key once it does start.
  it(
    "leaves its reference PDS unstarted when no account is on it, and takes up its secrets when one is made",
    async () => {
      const legacy = await mkdtemp(join(tmpdir(), "terrarium-reference-idle-"));
      const rotationKey = await newKey();
      const kept = {
        jwtSecret: "a".repeat(64),
        adminPassword: "b".repeat(32),
        rotationKey,
        port: await freePort()
      };

      try {
        await writeFile(
          join(legacy, "terrarium.json"),
          JSON.stringify({ version: 2, accounts: [], reference: kept })
        );

        const processes = referenceProcesses();

        try {
          await using terrarium = await createTerrarium({ dir: legacy });

          expect(processes.spawned).toEqual([]);
          expect(terrarium.referencePdses()).toEqual([]);

          const bob = await terrarium.createAccount({
            name: "bob",
            engine: "reference"
          });

          expect((await plcData(terrarium, bob.did)).rotationKeys).toEqual([
            await (await keyFrom(rotationKey)).exportPublicKey("did")
          ]);
          expect(
            JSON.parse(await readFile(join(legacy, "terrarium.json"), "utf8"))
          ).toMatchObject({ references: { reference: kept } });
        } finally {
          processes.stop();
        }
      } finally {
        await rm(legacy, { recursive: true, force: true, maxRetries: 5 });
      }
    },
    REFERENCE_MS
  );
});

const worker = {
  script: fileURLToPath(
    new URL("./fixtures/group-host/index.js", import.meta.url)
  ),
  compatibilityDate: "2026-09-01",
  durableObjects: { COUNT: "Count" },
  r2Buckets: ["FILES"],
  secrets: ["KEY"]
};

// `<name>.terrarium.test` is where an account called `<name>` has its Cirrus PDS and where a group host called `<name>` is, and `.<name>.test` is next to an account's default handle `<name>.test`: one name for two things would put two servers at one address, or two of them vouching for one handle. Each refusal comes before anything starts, and says what clashed.
describe("a reference PDS's name, which accounts and group hosts share", () => {
  let processes: ReturnType<typeof referenceProcesses>;
  let terrarium: Terrarium;

  beforeAll(async () => {
    processes = referenceProcesses();
    terrarium = await createTerrarium({
      groupHost: { name: "guilds", worker }
    });
    await Promise.all([
      terrarium.createAccount({ name: "alice" }),
      terrarium.createAccount({ name: "yan", handle: "yan.west.test" })
    ]);
  }, REFERENCE_MS);

  afterAll(async () => {
    processes.stop();
    await terrarium.dispose();
  }, PROCESS_HOOK_MS);

  it("is refused where an account, a group host or an account's handle has it, before anything starts", async () => {
    await expect(terrarium.startReferencePds("alice")).rejects.toThrow(
      "There can't be a reference PDS called alice: alice is an account's name"
    );
    await expect(terrarium.startReferencePds("guilds")).rejects.toThrow(
      "guilds is a group host's name"
    );
    await expect(terrarium.startReferencePds("west")).rejects.toThrow(
      "yan has the handle yan.west.test, under west.test"
    );
    await expect(
      terrarium.createAccount({ name: "zed", pds: "Bad Name" })
    ).rejects.toThrow(/lowercase letters, digits and dashes/u);
    await expect(
      terrarium.createAccount({ name: "zed", engine: "cirrus", pds: "east" })
    ).rejects.toThrow("can't be on Cirrus and on the reference PDS east");
    expect(processes.spawned).toEqual([]);
    expect(terrarium.referencePdses()).toEqual([]);
  });

  it(
    "keeps a new account off a reference PDS's name and out of its handle domain",
    async () => {
      await terrarium.startReferencePds("east");

      await expect(terrarium.createAccount({ name: "east" })).rejects.toThrow(
        "east is a reference PDS's name, at https://east.terrarium.test"
      );
      await expect(
        terrarium.createAccount({ name: "zed", handle: "zed.east.test" })
      ).rejects.toThrow(
        "zed.east.test is under east.test, which the reference PDS at https://east.terrarium.test vouches for itself"
      );
      expect(terrarium.account("east")).toBeUndefined();
      expect(terrarium.account("zed")).toBeUndefined();
    },
    REFERENCE_MS
  );

  // A group host starts with the sandbox, so its name is checked against the reference PDSes in the state file before either starts.
  it("refuses a group host named after a reference PDS in the state directory, before starting either", async () => {
    const kept = await mkdtemp(join(tmpdir(), "terrarium-reference-clash-"));
    const spawned = processes.spawned.length;

    try {
      await writeFile(
        join(kept, "terrarium.json"),
        JSON.stringify({
          version: 2,
          accounts: [],
          references: {
            east: {
              jwtSecret: "a".repeat(64),
              adminPassword: "b".repeat(32),
              rotationKey: await newKey(),
              port: await freePort()
            }
          }
        })
      );

      await expect(
        createTerrarium({ dir: kept, groupHost: { name: "east", worker } })
      ).rejects.toThrow("There's already a host at east.terrarium.test");
      expect(processes.spawned).toHaveLength(spawned);
    } finally {
      await rm(kept, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
