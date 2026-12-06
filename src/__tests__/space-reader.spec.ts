import * as CID from "@atcute/cid";
import { Client } from "@atcute/client";
import {
  CompositeDidDocumentResolver,
  PlcDidDocumentResolver
} from "@atcute/identity-resolver";
import type { Did, Nsid, SpaceRef } from "@atcute/lexicons/syntax";
import {
  delegationTokenProviderFromClient,
  XrpcSpaceCredentialResolver,
  type NotifyRegistrationProvider
} from "@atcute/space-client/credentials";
import { SpaceAccessDeniedError } from "@atcute/space-client/errors";
import {
  createHmacNotifyTokenProvider,
  SpaceNotifyVerifier
} from "@atcute/space-client/notify";
import {
  SpaceReader,
  type SpaceRepoHead,
  type SpaceSyncOptions,
  type SpaceSyncResult,
  type SpaceWriterOutcome
} from "@atcute/space-client/reader";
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
 * An app that syncs a space does it with a client library, and the first written apart from Bluesky's own is atcute's `@atcute/space-client`: it reads each writer's repo at their own PDS, verifies every record and commit against the host's MAC, replays `listRepoOps` into a commit's digest, decodes records strictly, and decides from each error code whether to retry, skip a writer, or stop. The conformance suite Terrarium's spaces are held to descends from Bluesky's own space package, so an independent client is a second opinion: what it refuses here, an app built on it would meet on the network.
 */

const NOTE = "dev.terrarium.test.note" as Nsid;
const ROOM = "dev.terrarium.test.room";
const SYNCER = "syncer.space-reader.internal";

const answerSchema = v.object({ space: v.string() });
const writtenSchema = v.object({ cid: v.string() });
const tokenSchema = v.object({ token: v.string() });
const sessionSchema = v.object({ accessJwt: v.string() });
/** A blob ref as `uploadBlob` gives it, kept whole for the record that names it. */
const blobSchema = v.object({
  blob: v.looseObject({ ref: v.object({ $link: v.string() }) })
});
const claimsSchema = v.object({ jti: v.string() });

/** What a server answered: its status, and its body, as JSON where it is, which a failing step shows. */
interface Answer {
  readonly status: number;
  readonly said: unknown;
}

/** Every outcome a sync yields, and how it ended. */
interface Synced {
  readonly outcomes: SpaceWriterOutcome[];
  readonly result: SpaceSyncResult;
}

const answered = async (response: Response): Promise<Answer> => {
  const text = await response.text();

  try {
    return { status: response.status, said: JSON.parse(text) };
  } catch {
    return { status: response.status, said: text };
  }
};

/** The host hears of a write from the writer's PDS a moment later: wait until its writer set has `repo` past `after`. */
const listed = async (
  reader: SpaceReader,
  repo: string,
  after = ""
): Promise<void> => {
  await expect
    .poll(
      async () =>
        (await reader.listWriters()).repos.some(
          (entry) =>
            entry.type === "repo_write" &&
            entry.repo === repo &&
            entry.repoRev > after
        ),
      { timeout: 15_000 }
    )
    .toBe(true);
};

const synced = async (
  reader: SpaceReader,
  options?: SpaceSyncOptions
): Promise<Synced> => {
  const run = reader.sync(options);
  const outcomes: SpaceWriterOutcome[] = [];

  for await (const outcome of run) {
    outcomes.push(outcome);
  }

  return { outcomes, result: run.result() };
};

describe.each<[EngineName, EngineName]>([
  ["cirrus", "reference"],
  ["reference", "cirrus"]
])(
  "@atcute/space-client reading a space hosted on %s, with a member on %s",
  (hostEngine, memberEngine) => {
    let terrarium: Terrarium;
    /** The space's authority. */
    let olive: Account;
    /** A member who writes, on the other engine. */
    let milo: Account;
    /** A member who reads, on the authority's engine, and never writes. */
    let nora: Account;
    const tokens = new Map<string, string>();

    const sandboxFetch: typeof fetch = async (input, init) =>
      terrarium.fetch(new Request(input, init));
    const didResolver = new CompositeDidDocumentResolver({
      methods: { plc: new PlcDidDocumentResolver({ fetch: sandboxFetch }) }
    });

    /** Call `nsid` as `account` at its own PDS: a procedure with `body`, or a query with `params`. */
    const call = async (
      account: Account,
      nsid: string,
      { body, params }: { body?: unknown; params?: Record<string, string> }
    ): Promise<Answer> =>
      answered(
        await sandboxFetch(
          `${account.endpoint}/xrpc/${nsid}${params ? `?${new URLSearchParams(params).toString()}` : ""}`,
          {
            method: body === undefined ? "GET" : "POST",
            headers: {
              authorization: `Bearer ${tokens.get(account.name) ?? ""}`,
              ...(body !== undefined && { "content-type": "application/json" })
            },
            ...(body !== undefined && { body: JSON.stringify(body) })
          }
        )
      );

    /** `account`'s app's client at its PDS, which asks it for delegation tokens. */
    const clientOf = (account: Account): Client =>
      new Client({
        handler: async (pathname, init) => {
          const headers = new Headers(init.headers);

          headers.set(
            "authorization",
            `Bearer ${tokens.get(account.name) ?? ""}`
          );

          return sandboxFetch(new URL(pathname, account.endpoint), {
            ...init,
            headers
          });
        }
      });

    /** A reader of `space` as an app makes one: in `as`'s name by their PDS's delegation, or in no one's. */
    const readerOf = (
      space: SpaceRef,
      as: Account | undefined,
      {
        fetch = sandboxFetch,
        notify
      }: {
        fetch?: typeof globalThis.fetch;
        notify?: NotifyRegistrationProvider;
      } = {}
    ): SpaceReader =>
      new SpaceReader({
        space,
        didResolver,
        fetch,
        credentialResolver: new XrpcSpaceCredentialResolver({
          didResolver,
          fetch,
          ...(as && {
            delegationTokenProvider: delegationTokenProviderFromClient(
              clientOf(as)
            )
          }),
          ...(notify && { notifyRegistrationProvider: notify })
        })
      });

    /** A space under olive with a memberspace policy, and its members. */
    const spaceWith = async (
      policy: Record<string, unknown>,
      members: readonly { did: string; read: boolean; write: boolean }[]
    ): Promise<SpaceRef> => {
      const created = await call(olive, "com.atproto.space.createSpace", {
        body: {
          spaceType: ROOM,
          policy: { $type: "com.atproto.memberspace.policy", ...policy }
        }
      });

      expect(created).toMatchObject({ status: 200 });

      const { space } = v.parse(answerSchema, created.said);

      if (members.length > 0) {
        await expect(
          call(olive, "com.atproto.memberspace.putMembers", {
            body: { space, members }
          })
        ).resolves.toMatchObject({ status: 200 });
      }

      return space as SpaceRef;
    };

    /** `account` writes `record` at `rkey` in its own repo in `space`, from its own PDS: the record's CID. */
    const write = async (
      account: Account,
      space: SpaceRef,
      rkey: string,
      record: Record<string, unknown>
    ): Promise<string> => {
      const written = await call(account, "com.atproto.space.putRecord", {
        body: { space, repo: account.did, collection: NOTE, rkey, record }
      });

      expect(written).toMatchObject({ status: 200 });

      return v.parse(writtenSchema, written.said).cid;
    };

    /** Each call a reader makes, and what was answered, in order. */
    const recording =
      (log: string[]): typeof fetch =>
      async (input, init) => {
        const request = new Request(input, init);
        const response = await terrarium.fetch(request);

        log.push(
          `${new URL(request.url).pathname.replace("/xrpc/", "")} ${String(response.status)}`
        );

        return response;
      };

    beforeAll(async () => {
      terrarium = await createTerrarium();
      [olive, milo, nora] = await Promise.all([
        terrarium.createAccount({ name: "olive", engine: hostEngine }),
        terrarium.createAccount({ name: "milo", engine: memberEngine }),
        terrarium.createAccount({ name: "nora", engine: hostEngine })
      ]);

      await Promise.all(
        [olive, milo, nora].map(async (account) => {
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

    // The first thing an app does with a space: read what another member wrote, at that member's own PDS, with the credential the authority issued its user, every byte checked against the writer's MAC.
    it("reads a record another member wrote on another PDS, in a member's name, verified", async () => {
      const space = await spaceWith({}, [
        { did: milo.did, read: true, write: true },
        { did: nora.did, read: true, write: false }
      ]);
      const cid = await write(milo, space, "hello", {
        $type: NOTE,
        text: "from another PDS"
      });

      await expect(
        readerOf(space, nora).getRecord(milo.did as Did, NOTE, "hello")
      ).resolves.toEqual({
        uri: `${space}/${milo.did}/${NOTE}/hello`,
        cid,
        value: { $type: NOTE, text: "from another PDS" }
      });
    }, 60_000);

    // How an app keeps a space: a whole sync once, then from its checkpoint only what changed. The changes come by replaying the writer's `listRepoOps` into its commit's digest, which the reader trusts only if the two agree; a reader that kept nothing takes the repo whole. Each record's keys are written out of canonical order, which a host must put in order: the reader refuses a record that isn't canonical DAG-CBOR.
    it("syncs every writer and their records from nothing, then from a checkpoint only what changed", async () => {
      const space = await spaceWith({}, [
        { did: milo.did, read: true, write: true },
        { did: nora.did, read: true, write: false }
      ]);
      const note = (text: string): Record<string, unknown> => ({
        text,
        $type: NOTE,
        n: text.length
      });
      const cids = {
        own: await write(olive, space, "own", note("the authority's")),
        a: await write(milo, space, "a", note("kept")),
        b: await write(milo, space, "b", note("to be changed")),
        c: await write(milo, space, "c", note("to be deleted"))
      };
      const reader = readerOf(space, nora);

      await listed(reader, milo.did);
      await listed(reader, olive.did);

      const heads = new Map<string, SpaceRepoHead>();
      const head = (repo: Did): SpaceRepoHead | undefined => heads.get(repo);
      const first = await synced(reader, { head });
      const keep = ({ outcomes }: Synced): void => {
        for (const outcome of outcomes) {
          if (outcome.type === "synced" && outcome.result.type !== "empty") {
            heads.set(outcome.repo, {
              rev: outcome.result.commit.rev,
              state: outcome.result.state
            });
          }
        }
      };

      expect(first.result).toMatchObject({
        type: "completed",
        complete: true,
        failed: []
      });
      expect(
        first.outcomes
          .flatMap((outcome) =>
            outcome.type === "synced" && outcome.result.type === "snapshot"
              ? outcome.result.records.map(
                  ({ rkey, cid, value }) =>
                    `${outcome.repo} ${rkey} ${CID.toString(cid)} ${String(value["text"])}`
                )
              : [`${outcome.repo} ${outcome.type}`]
          )
          .toSorted()
      ).toEqual(
        [
          `${olive.did} own ${cids.own} the authority's`,
          `${milo.did} a ${cids.a} kept`,
          `${milo.did} b ${cids.b} to be changed`,
          `${milo.did} c ${cids.c} to be deleted`
        ].toSorted()
      );
      keep(first);

      if (first.result.type !== "completed") {
        return;
      }

      const before = heads.get(milo.did)?.rev ?? "";
      const changed = {
        b: await write(milo, space, "b", note("changed")),
        d: await write(milo, space, "d", note("new"))
      };

      await expect(
        call(milo, "com.atproto.space.deleteRecord", {
          body: { space, repo: milo.did, collection: NOTE, rkey: "c" }
        })
      ).resolves.toMatchObject({ status: 200 });
      await listed(reader, milo.did, before);

      const second = await synced(reader, {
        checkpoint: first.result.checkpoint,
        head
      });

      // Only milo wrote since, and only what he changed comes back.
      expect(second.result).toMatchObject({ type: "completed", failed: [] });
      expect(second.outcomes).toMatchObject([
        { type: "synced", repo: milo.did, result: { type: "changes" } }
      ]);

      const [outcome] = second.outcomes;
      const changes =
        outcome?.type === "synced" && outcome.result.type === "changes"
          ? outcome.result.changes
          : [];

      expect(
        changes.toSorted((x, y) => x.rkey.localeCompare(y.rkey))
      ).toMatchObject([
        { type: "put", rkey: "b", cid: changed.b, prev: cids.b },
        { type: "delete", rkey: "c", prev: cids.c },
        { type: "put", rkey: "d", cid: changed.d, prev: null }
      ]);

      // A reader that kept nothing takes milo's repo whole, as it stands now, verified to the same digest.
      await using repo = await reader.streamRepo(milo.did as Did);
      const records: string[] = [];

      for await (const { rkey, cid } of repo.records) {
        records.push(`${rkey} ${CID.toString(cid)}`);
      }

      expect(records.toSorted()).toEqual([
        `a ${cids.a}`,
        `b ${changed.b}`,
        `d ${changed.d}`
      ]);
      expect(repo.lthash().state()).toEqual(
        outcome?.type === "synced" && outcome.result.type === "changes"
          ? outcome.result.state
          : undefined
      );
    }, 120_000);

    // A syncer drops a removed writer's records only if it's told of the removal, and it learns of it from its checkpoint, not a whole listing. A member who never wrote is in no writer set, and reading their repo finds it empty, which a syncer must be able to tell from a writer it failed to read.
    it("reports a writer removed from the space as removed, and finds a member who never wrote empty, not failed", async () => {
      const space = await spaceWith({}, [
        { did: milo.did, read: true, write: true },
        { did: nora.did, read: true, write: true }
      ]);

      await write(milo, space, "hello", { $type: NOTE, text: "hello" });

      const reader = readerOf(space, nora);

      await listed(reader, milo.did);

      const first = await synced(reader);

      expect(first.result).toMatchObject({ type: "completed", failed: [] });
      expect(first.outcomes.map(({ repo }) => repo)).not.toContain(nora.did);

      if (first.result.type !== "completed") {
        return;
      }

      await expect(
        call(olive, "com.atproto.space.removeWriter", {
          body: { space, repo: milo.did }
        })
      ).resolves.toMatchObject({ status: 200 });

      const second = await synced(reader, {
        checkpoint: first.result.checkpoint
      });

      expect(second.result).toMatchObject({ type: "completed", failed: [] });
      expect(second.outcomes).toMatchObject([
        { type: "removed", repo: milo.did }
      ]);
      await expect(reader.syncRepo(nora.did as Did)).resolves.toEqual({
        type: "empty"
      });
    }, 120_000);

    // Revocation is how an authority takes back a credential before it expires, and the reader's answer to one is to ask for a new credential once: a member still in the space reads on, and one the authority has since let go is refused, with the error the library documents, not retried again.
    it("asks once for a new credential when the authority has revoked one, and is refused when it no longer grants one", async () => {
      const space = await spaceWith({}, [
        { did: milo.did, read: true, write: true },
        { did: nora.did, read: true, write: false }
      ]);

      await write(milo, space, "hello", { $type: NOTE, text: "hello" });

      const log: string[] = [];
      const reader = readerOf(space, nora, { fetch: recording(log) });
      /** The authority revokes the reader's credential at milo's PDS, as the authority, by service auth from its own PDS. */
      const revoke = async (): Promise<void> => {
        const { token } = await reader.authorize();
        const [, payload = ""] = token.split(".");
        const { jti } = v.parse(
          claimsSchema,
          JSON.parse(Buffer.from(payload, "base64url").toString())
        );
        const auth = await call(olive, "com.atproto.server.getServiceAuth", {
          params: {
            aud: milo.did,
            lxm: "com.atproto.space.notifyCredentialsRevoked"
          }
        });

        expect(auth).toMatchObject({ status: 200 });

        const revoked = await answered(
          await sandboxFetch(
            `${milo.endpoint}/xrpc/com.atproto.space.notifyCredentialsRevoked`,
            {
              method: "POST",
              headers: {
                authorization: `Bearer ${v.parse(tokenSchema, auth.said).token}`,
                "content-type": "application/json"
              },
              body: JSON.stringify({ space, credentials: [jti] })
            }
          )
        );

        expect(revoked).toMatchObject({ status: 200 });
      };

      await expect(
        reader.getRecord(milo.did as Did, NOTE, "hello")
      ).resolves.toMatchObject({ value: { text: "hello" } });
      await revoke();
      log.length = 0;

      // Nora is still a member: one new credential, and the read goes on.
      await expect(
        reader.getRecord(milo.did as Did, NOTE, "hello")
      ).resolves.toMatchObject({ value: { text: "hello" } });
      expect(log).toEqual([
        "com.atproto.space.getRecord 401",
        "com.atproto.space.authorizeSpaceSync 200",
        "com.atproto.space.getRecord 200"
      ]);

      await revoke();
      await expect(
        call(olive, "com.atproto.memberspace.removeMembers", {
          body: { space, dids: [nora.did] }
        })
      ).resolves.toMatchObject({ status: 200 });
      log.length = 0;

      // Nora is not: the authority refuses her a new one, and the reader stops there.
      const refused = await reader
        .getRecord(milo.did as Did, NOTE, "hello")
        .catch((error: unknown) => error);

      expect(refused).toBeInstanceOf(SpaceAccessDeniedError);
      expect(log).toEqual([
        "com.atproto.space.getRecord 401",
        expect.stringMatching(
          /^com\.atproto\.space\.authorizeSpaceSync 4\d\d$/u
        )
      ]);
    }, 120_000);

    // A public space is read by anyone, with no account behind the reader: the authority issues a credential to no one in particular, and the writer's PDS honours it.
    it("reads a public-read space with no delegation", async () => {
      const space = await spaceWith({ publicRead: true }, [
        { did: milo.did, read: true, write: true }
      ]);

      await write(milo, space, "hello", { $type: NOTE, text: "for anyone" });

      const reader = readerOf(space, undefined);

      await expect(
        reader.getRecord(milo.did as Did, NOTE, "hello")
      ).resolves.toMatchObject({ value: { text: "for anyone" } });
      await listed(reader, milo.did);
      await expect(synced(reader)).resolves.toMatchObject({
        outcomes: [{ type: "synced", repo: milo.did }],
        result: { type: "completed", failed: [] }
      });
    }, 60_000);

    // A record's picture lives at the writer's PDS, behind the space's credential, and the reader takes it only if its bytes hash to the CID the record names.
    it("fetches a blob a record refers to, its CID checked", async () => {
      const space = await spaceWith({}, [
        { did: milo.did, read: true, write: true },
        { did: nora.did, read: true, write: false }
      ]);
      const bytes = crypto.getRandomValues(new Uint8Array(64));
      const uploaded = await answered(
        await sandboxFetch(
          `${milo.endpoint}/xrpc/com.atproto.repo.uploadBlob`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${tokens.get(milo.name) ?? ""}`,
              "content-type": "application/octet-stream"
            },
            body: bytes
          }
        )
      );

      expect(uploaded).toMatchObject({ status: 200 });

      const { blob } = v.parse(blobSchema, uploaded.said);

      await write(milo, space, "picture", {
        $type: NOTE,
        text: "a picture",
        picture: blob
      });

      const fetched = await readerOf(space, nora).getBlob(
        milo.did as Did,
        blob.ref.$link
      );

      expect(fetched?.bytes).toEqual(bytes);
    }, 60_000);

    // A syncer hears of each write from the authority, at the endpoint it registered with its credential, and must be able to tell those notices from anyone else's: the token it gave is the proof.
    it("takes the authority's notice of a write, which the library validates, and refuses one with the wrong token", async () => {
      const space = await spaceWith({}, [
        { did: milo.did, read: true, write: true },
        { did: nora.did, read: true, write: false }
      ]);
      const getToken = createHmacNotifyTokenProvider(
        crypto.getRandomValues(new Uint8Array(32))
      );
      const verifier = new SpaceNotifyVerifier({ getToken });
      const heard: unknown[] = [];

      // oxlint-disable-next-line eslint/no-unused-vars -- held for its scope, which is what `using` is for.
      using _syncer = terrarium.mount(SYNCER, async (request) => {
        const { pathname } = new URL(request.url);
        const body: unknown = await request.json();

        if (pathname === "/xrpc/com.atproto.space.confirmRegistration") {
          const confirmed = await verifier.confirmRegistration(body);

          return confirmed.ok
            ? Response.json({ challenge: confirmed.value.challenge })
            : Response.json({ error: "InvalidRequest" }, { status: 400 });
        }

        heard.push(body);

        return new Response(null, { status: 200 });
      });

      const reader = readerOf(space, nora, {
        notify: async (ref) => ({
          endpoint: `https://${SYNCER}`,
          token: await getToken(ref)
        })
      });

      await write(milo, space, "first", { $type: NOTE, text: "first" });
      await listed(reader, milo.did);

      const { spaceRev } = await reader.authorize({ noCache: true });

      expect(spaceRev).toBeDefined();
      heard.length = 0;
      await write(milo, space, "second", { $type: NOTE, text: "second" });
      await expect
        .poll(() => heard.length, { timeout: 15_000 })
        .toBeGreaterThan(0);

      const [notice] = heard;

      // And it follows on from the revision the credential was issued at, so the syncer knows it missed nothing in between.
      await expect(verifier.verifyUpdate(notice)).resolves.toMatchObject({
        ok: true,
        value: {
          type: "repo_write",
          space,
          repo: milo.did,
          prevSpaceRev: spaceRev
        }
      });
      await expect(
        verifier.verifyUpdate({
          ...(notice as Record<string, unknown>),
          token: await getToken(`${space}x` as SpaceRef)
        })
      ).resolves.toMatchObject({ ok: false, reason: "invalid_token" });
    }, 60_000);
  }
);
