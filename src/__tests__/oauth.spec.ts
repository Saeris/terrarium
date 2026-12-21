import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  CompositeDidDocumentResolver,
  LocalActorResolver,
  PlcDidDocumentResolver,
  WellKnownHandleResolver
} from "@atcute/identity-resolver";
import { isDid } from "@atcute/lexicons/syntax";
import { MemoryStore, OAuthClient } from "@atcute/oauth-node-client";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { approve } from "../oauth";
import {
  createTerrarium,
  type Account,
  type EngineName,
  type Terrarium
} from "../terrarium";
import { PROCESS_HOOK_MS } from "./hooks";

/**
 * An app's sign-in approved on the account's own PDS without a browser, as `signIn` approves it in one: so a test of an app's server, or of what a scope lets it do, needn't start Chromium to get a session. Each PDS's page is driven differently, Cirrus's form and the reference PDS's own API, so everything here runs on both.
 */

const NOTE = "dev.terrarium.test.note";
/** Every space the account is in, whoever's: the broad grant both PDSes' pages warn about. */
const EVERY_SPACE = "space:*?authority=*";
const REFERENCE_BUILT = existsSync(
  fileURLToPath(new URL("../../dist/reference-child.mjs", import.meta.url))
);

/** Where `client` would send a browser to sign `account` in. */
const authorization = async (
  client: OAuthClient,
  { did }: Account
): Promise<URL> => {
  if (!isDid(did)) {
    throw new Error(`${did} isn't a DID.`);
  }

  return (
    await client.authorize({ target: { type: "account", identifier: did } })
  ).url;
};

describe("approving an app's sign-in without a browser", () => {
  let terrarium: Terrarium;
  const accounts = new Map<EngineName, Account>();

  /** The account on `engine`. */
  const on = (engine: EngineName): Account => {
    const found = accounts.get(engine);

    if (found === undefined) {
      throw new Error(`No account on ${engine}: the sandbox didn't start.`);
    }

    return found;
  };

  /** An app's own OAuth client, inside the sandbox at `host`, asking for `scope`: a client whose metadata the PDS fetches, as a deployed app's is. */
  const appAt = (host: string, scope: string): OAuthClient => {
    const { fetch } = terrarium;
    const client = new OAuthClient({
      metadata: {
        client_id: `https://${host}/client-metadata.json`,
        client_name: "Example",
        redirect_uris: [`https://${host}/callback`],
        scope
      },
      actorResolver: new LocalActorResolver({
        handleResolver: new WellKnownHandleResolver({ fetch }),
        didDocumentResolver: new CompositeDidDocumentResolver({
          methods: { plc: new PlcDidDocumentResolver({ fetch }) }
        })
      }),
      stores: { sessions: new MemoryStore(), states: new MemoryStore() },
      fetch
    });

    terrarium.mount(host, async () => Response.json(client.metadata));

    return client;
  };

  beforeAll(async () => {
    if (!REFERENCE_BUILT) {
      throw new Error(
        "dist/reference-child.mjs is missing: build with `vp pack` before testing the reference PDS."
      );
    }

    terrarium = await createTerrarium();
    accounts.set("cirrus", await terrarium.createAccount({ name: "alice" }));
    accounts.set(
      "reference",
      await terrarium.createAccount({ name: "bob", engine: "reference" })
    );
  }, 120_000);

  afterAll(async () => {
    await terrarium.dispose();
  }, PROCESS_HOOK_MS);

  describe.each<EngineName>(["cirrus", "reference"])("on %s", (engine) => {
    it("sends the app's own client back to its callback with a code, and the session the app gets writes as the account", async () => {
      const account = on(engine);
      const client = appAt(
        `own-${engine}.example.internal`,
        `atproto repo:${NOTE}`
      );
      const back = await approve(
        terrarium,
        account,
        await authorization(client, account)
      );

      // Where a browser would land: the app's callback, with what it needs to finish.
      expect(back.origin + back.pathname).toBe(
        `https://own-${engine}.example.internal/callback`
      );
      expect(back.searchParams.get("iss")).toBe(account.endpoint);

      const { session } = await client.callback(back.searchParams);
      const created = await session.handle(
        "/xrpc/com.atproto.repo.createRecord",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            repo: account.did,
            collection: NOTE,
            record: { $type: NOTE, text: "approved headlessly" }
          })
        }
      );

      expect(session.did).toBe(account.did);
      expect(created.status).toBe(200);
    }, 60_000);

    // A person ticks "I understand" before either page will let them grant every space they're in; approve ticks it as signIn does, and the app gets what it asked for.
    // What a correct client does on a PDS, whose own refusals along the way (a nonce for each server, a record that isn't there) aren't failures: a passing sign-in marked as failing hides the refusal that matters in one that doesn't pass.
    it("leaves nothing marked as failed in the event log of a sign-in that worked", async () => {
      const account = on(engine);
      const mark = terrarium.events.mark(`signs in on ${engine}`);
      const client = appAt(
        `clean-${engine}.example.internal`,
        `atproto repo:${NOTE}`
      );
      const back = await approve(
        terrarium,
        account,
        await authorization(client, account)
      );
      const { session } = await client.callback(back.searchParams);
      const missing = await session.handle(
        `/xrpc/com.atproto.repo.getRecord?repo=${account.did}&collection=${NOTE}&rkey=missing`,
        {}
      );
      const nobody = await terrarium.fetch(
        `${account.endpoint}/xrpc/com.atproto.identity.resolveHandle?handle=nobody.${engine === "cirrus" ? "alice.test" : "reference.test"}`
      );

      expect(missing.status).toBeGreaterThanOrEqual(400);
      expect(nobody.status).toBeGreaterThanOrEqual(400);
      await expect(
        terrarium.events.list({ since: mark.seq, failed: true })
      ).resolves.toEqual([]);

      const { expected } = await terrarium.events.summary({ since: mark.seq });

      expect(expected).toMatchObject({
        // Cirrus asks a client for no nonce here.
        ...(engine === "reference" && { use_dpop_nonce: expect.any(Number) }),
        RecordNotFound: 1,
        HandleNotFound: expect.any(Number)
      });
    }, 60_000);

    it("grants a broad grant the page warns about, as signIn ticks the warning", async () => {
      const account = on(engine);
      const client = appAt(
        `broad-${engine}.example.internal`,
        `atproto ${EVERY_SPACE}`
      );
      const back = await approve(
        terrarium,
        account,
        await authorization(client, account)
      );
      const { session } = await client.callback(back.searchParams);

      await expect(session.getTokenInfo()).resolves.toMatchObject({
        scope: `atproto ${EVERY_SPACE}`
      });
    }, 60_000);

    it("says why the PDS refused the account: a wrong password", async () => {
      const account = on(engine);
      const signing = approve(
        terrarium,
        { ...account, password: "not the password" },
        await authorization(
          appAt(`wrong-${engine}.example.internal`, "atproto"),
          account
        )
      );
      // Through the reference PDS's API, which isn't public, the error names the step, what the PDS said, its version, and the way round it.
      const said =
        engine === "cirrus"
          ? /^alice\.test's PDS refused the sign-in: Invalid password$/u
          : /^bob\.reference\.test's PDS, the reference PDS \(@atproto\/pds \d+\.\d+\.\d+\), refused the sign-in: 400 \{"error":"invalid_request","error_description":"Invalid identifier or password"\}\..*signIn from @saeris\/terrarium\/playwright/u;

      await expect(signing).rejects.toThrow(said);
    }, 60_000);

    // A PDS spends each request on one sign-in, and says so its own way: Cirrus on its page, which approve throws with; the reference PDS by sending the browser back to the app with an error, which approve hands over as the browser would, for the app's callback to handle.
    it("does what the PDS does with a request approved already", async () => {
      const account = on(engine);
      const url = await authorization(
        appAt(`twice-${engine}.example.internal`, "atproto"),
        account
      );

      await approve(terrarium, account, url);

      const again = approve(terrarium, account, url);

      if (engine === "cirrus") {
        await expect(again).rejects.toThrow(
          "alice.test's PDS refused the authorization: "
        );

        return;
      }

      const back = await again;

      expect(back.origin + back.pathname).toBe(
        "https://twice-reference.example.internal/callback"
      );
      expect(Object.fromEntries(back.searchParams)).toMatchObject({
        error: "access_denied",
        error_description: "This request was already authorized"
      });
    }, 60_000);
  });

  // What the warning is to each PDS: Cirrus holds the form to it, and refuses a broad grant posted without the box ticked; the reference PDS's consent API takes only `{ did, scope?, acceptedTerms? }`, so the box is its page's alone, and the grant goes through with nothing acknowledged.
  describe("the warning before a broad grant", () => {
    it("is held to by Cirrus, which refuses the grant posted without it", async () => {
      const alice = on("cirrus");
      const url = await authorization(
        appAt("unticked-cirrus.example.internal", `atproto ${EVERY_SPACE}`),
        alice
      );
      const posted = await terrarium.fetch(
        `${alice.endpoint}/oauth/authorize`,
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            request_uri: url.searchParams.get("request_uri") ?? "",
            client_id: url.searchParams.get("client_id") ?? "",
            password: alice.password,
            action: "allow"
          }),
          redirect: "manual"
        }
      );

      expect(posted.status).toBe(400);
      await expect(posted.text()).resolves.toContain(
        "Confirm you understand the highlighted permissions before allowing access."
      );
    }, 60_000);

    it("isn't asked by the reference PDS's API, which grants it with nothing acknowledged", async () => {
      const bob = on("reference");
      const client = appAt(
        "unticked-reference.example.internal",
        `atproto ${EVERY_SPACE}`
      );
      // On the reference PDS, approve signs in and consents with `{ did }` alone: nothing in it acknowledges anything.
      const back = await approve(
        terrarium,
        bob,
        await authorization(client, bob)
      );
      const { session } = await client.callback(back.searchParams);

      await expect(session.getTokenInfo()).resolves.toMatchObject({
        scope: `atproto ${EVERY_SPACE}`
      });
    }, 60_000);
  });

  it("approves only on the account's own PDS, where its DID document says it is", async () => {
    const alice = on("cirrus");
    const url = await authorization(
      appAt("elsewhere.example.internal", "atproto"),
      on("reference")
    );

    await expect(approve(terrarium, alice, url)).rejects.toThrow(
      `isn't alice.test's PDS, which is at ${alice.endpoint}`
    );
  }, 60_000);
});
