import {
  credentialGet,
  obtainCredentialViaDelegation,
  type CheckContext
} from "@getcirrus/space-conformance";
import * as v from "valibot";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
// From the package's entry, as an app testing against both engines imports them.
import {
  createTerrarium,
  type Account,
  type EngineName,
  type Terrarium
} from "../index";
import { PROCESS_HOOK_MS } from "./hooks";

/**
 * What a hackathon team builds on: a space hosted on one PDS, with members whose own PDSes are other implementations. A member writes to it from their PDS, the host learns of the write, and an app syncing the space reads it from the member's PDS with the credential the host issued. Each PDS passing the conformance suite on its own doesn't show the two talk to each other; this does, both ways round.
 */

const NOTE = "dev.terrarium.test.note";
const ROOM = "dev.terrarium.test.room";

const sessionSchema = v.object({ accessJwt: v.string() });
const spaceSchema = v.object({ space: v.string() });
/** The writer set: a repo that's written has a revision, one that was removed has none. */
const writersSchema = v.object({
  repos: v.array(
    v.object({ repo: v.string(), repoRev: v.optional(v.string()) })
  )
});
const recordSchema = v.object({
  value: v.object({ text: v.string() })
});

describe.each<[EngineName, EngineName]>([
  ["cirrus", "reference"],
  ["reference", "cirrus"]
])("a space hosted on %s, with a member on %s", (hostEngine, memberEngine) => {
  let terrarium: Terrarium;
  let owner: Account;
  let member: Account;
  const tokens = new Map<string, string>();

  const sandboxFetch: typeof fetch = async (input, init) =>
    terrarium.fetch(new Request(input, init));

  const call = async (
    account: Account,
    method: string,
    body: unknown
  ): Promise<Response> =>
    sandboxFetch(`${account.endpoint}/xrpc/${method}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokens.get(account.name) ?? ""}`,
        "content-type": "application/json"
      },
      body: JSON.stringify(body)
    });

  /** What the suite's helpers act through: an app signed in as `account`, talking to `target`'s PDS. */
  const contextFor = (account: Account, target: Account): CheckContext => ({
    target: {
      origin: target.endpoint,
      did: target.did,
      plcDirectory: terrarium.plcUrl
    },
    fetch: sandboxFetch,
    operator: {
      oauth: false,
      async authorize(init) {
        init.headers.set(
          "authorization",
          `Bearer ${tokens.get(account.name) ?? ""}`
        );
      }
    },
    state: new Map(),
    log() {
      // Nothing to report into.
    }
  });

  beforeAll(async () => {
    terrarium = await createTerrarium();
    owner = await terrarium.createAccount({
      name: "olive",
      engine: hostEngine
    });
    member = await terrarium.createAccount({
      name: "milo",
      engine: memberEngine
    });

    await Promise.all(
      [owner, member].map(async (account) => {
        const session = await sandboxFetch(
          `${account.endpoint}/xrpc/com.atproto.server.createSession`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              identifier: account.handle,
              password: account.password
            })
          }
        );

        tokens.set(
          account.name,
          v.parse(sessionSchema, await session.json()).accessJwt
        );
      })
    );
  }, 120_000);

  afterAll(async () => {
    await terrarium.dispose();
  }, PROCESS_HOOK_MS);

  it("takes a member's write from their own PDS, which a syncer reads there with the host's credential", async () => {
    const created = await call(owner, "com.atproto.space.createSpace", {
      spaceType: ROOM,
      skey: "lobby",
      policy: { $type: "com.atproto.memberspace.policy" }
    });

    // With what it said, so a refusal reads as one.
    expect({
      status: created.status,
      said: await created.clone().text()
    }).toMatchObject({ status: 200 });

    const { space } = v.parse(spaceSchema, await created.json());
    const added = await call(owner, "com.atproto.memberspace.putMembers", {
      space,
      members: [{ did: member.did, read: true, write: true }]
    });

    // With what it said, so a refusal reads as one.
    expect({
      status: added.status,
      said: await added.clone().text()
    }).toMatchObject({ status: 200 });

    // From the member's own PDS, as their app would write it.
    const written = await call(member, "com.atproto.space.createRecord", {
      space,
      repo: member.did,
      collection: NOTE,
      rkey: "hello",
      record: { $type: NOTE, text: "from another PDS" }
    });

    // With what it said, so a refusal reads as one.
    expect({
      status: written.status,
      said: await written.clone().text()
    }).toMatchObject({ status: 200 });

    // An app syncing the space, signed in as the owner: a credential from the host.
    const { credential, result } = await obtainCredentialViaDelegation(
      contextFor(owner, owner),
      space
    );

    expect({ credential, said: result.json }).toMatchObject({
      credential: expect.anything()
    });

    if (!credential) {
      return;
    }

    // The host hears of the write from the member's PDS, which it may do a moment later.
    let writers: string[] = [];

    for (let tries = 0; tries < 20 && !writers.includes(member.did); tries++) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- polling: each try waits for the one before it.
      const listed = await credentialGet(
        contextFor(owner, owner),
        credential,
        "com.atproto.space.listWriters",
        { space }
      );

      writers = v
        .parse(writersSchema, listed.json)
        .repos.filter(({ repoRev }) => repoRev !== undefined)
        .map(({ repo }) => repo);

      if (!writers.includes(member.did)) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- polling: the pause between tries.
        await new Promise((resolve) => {
          setTimeout(resolve, 250);
        });
      }
    }

    expect(writers).toContain(member.did);

    // And the record itself, from the member's PDS, with the host's credential.
    const read = await credentialGet(
      contextFor(owner, member),
      credential,
      "com.atproto.space.getRecord",
      { space, repo: member.did, collection: NOTE, rkey: "hello" }
    );

    expect({ status: read.status, said: read.json }).toMatchObject({
      status: 200
    });
    expect(v.parse(recordSchema, read.json).value.text).toBe(
      "from another PDS"
    );
  }, 60_000);
});
