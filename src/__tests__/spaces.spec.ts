import {
  ALPHA_BUILD,
  createSyncerInbox,
  filterCatalog,
  runChecks,
  type RunReport
} from "@getcirrus/space-conformance";
import {
  fullCatalog,
  KeypairIdentityProvider
} from "@getcirrus/space-conformance/full";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createTerrarium, type Account, type Terrarium } from "../terrarium";

/**
 * Atmosphere spaces are why people reach for a sandbox now: permissioned data that no relay carries, between a space's host, its members' PDSes and the apps that sync it. Terrarium's accounts have to host spaces as a real PDS does, so an app built against the sandbox works against the network. Cirrus's own black-box conformance suite is the judge, run against an account's PDS at its real address, with every party the protocol calls back (syncers, managing apps, foreign identities) living inside the sandbox as an app would.
 */

const INBOX = "inbox.conformance.internal";

/** A did:web host for a harness identity: one host each, since atproto's did:web has no paths. */
const hostFor = (role: string): string =>
  `${role.toLowerCase().replaceAll(/[^a-z0-9-]/gu, "-")}.identities.internal`;

describe("atproto spaces", () => {
  let terrarium: Terrarium;
  let alice: Account;
  let report: RunReport;

  beforeAll(async () => {
    terrarium = await createTerrarium();
    alice = await terrarium.createAccount({ name: "alice" });

    const sandboxFetch: typeof fetch = async (input, init) =>
      terrarium.fetch(new Request(input, init));
    const identities = new KeypairIdentityProvider((role, didKey) => {
      const host = hostFor(role);
      const did = `did:web:${host}`;

      terrarium.mount(host, async (request) =>
        new URL(request.url).pathname === "/.well-known/did.json"
          ? Response.json(KeypairIdentityProvider.didDocument({ did, didKey }))
          : new Response("Not found", { status: 404 })
      );

      return did;
    });
    const inboxIdentity = await identities.identity("inbox");
    const inbox = createSyncerInbox({
      endpoint: `https://${INBOX}`,
      service: `${inboxIdentity.did}#atproto_pds`
    });

    // The inbox's identity names the inbox as its service, so the space host can call it as a managing app.
    terrarium.mount(hostFor("inbox"), async (request) =>
      new URL(request.url).pathname === "/.well-known/did.json"
        ? Response.json(
            KeypairIdentityProvider.didDocument(inboxIdentity, {
              serviceEndpoint: `https://${INBOX}`
            })
          )
        : new Response("Not found", { status: 404 })
    );
    terrarium.mount(INBOX, async (request) => inbox.handle(request));

    const session = (await (
      await sandboxFetch(
        `${alice.endpoint}/xrpc/com.atproto.server.createSession`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            identifier: alice.handle,
            password: alice.password
          })
        }
      )
    ).json()) as { accessJwt: string };

    report = await runChecks({
      catalog: filterCatalog(fullCatalog, {
        capabilities: [
          "operator",
          "pds-blobs",
          "pds-delegation",
          "identities",
          "syncer-inbox"
        ],
        destructive: true
      }),
      context: {
        target: {
          origin: alice.endpoint,
          did: alice.did,
          implementation: "cirrus",
          plcDirectory: terrarium.plcUrl
        },
        fetch: sandboxFetch,
        operator: {
          oauth: false,
          async authorize(init) {
            init.headers.set("authorization", `Bearer ${session.accessJwt}`);
          }
        },
        identities,
        syncerInbox: inbox.inbox
      },
      suiteVersion: "0.1.0",
      alphaBuild: ALPHA_BUILD
    });
  }, 600_000);

  afterAll(async () => {
    await terrarium.dispose();
  });

  it("passes every check the spaces alpha asks of a PDS", () => {
    const failed = report.results
      .filter(({ status }) => status === "fail" || status === "error")
      .map(
        ({ id, tier, status, detail }) => `${tier} ${id} (${status}): ${detail}`
      );

    expect(failed).toEqual([]);
  });

  it("runs every check but the ones that wait out real expiry windows", () => {
    // A check the harness can't run is reported as skipped, and a skip must never read as a pass: only the slow ones are left out, which wait a registration's real lifetime.
    const skipped = report.results
      .filter(({ status }) => status === "skipped")
      .filter(({ detail }) => detail !== "slow checks not enabled")
      .map(({ id, detail }) => `${id}: ${detail}`);

    expect(skipped).toEqual([]);
    expect(report.summary.pass).toBeGreaterThan(100);
  });
});
