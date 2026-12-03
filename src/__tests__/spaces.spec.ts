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
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import {
  createTerrarium,
  type Account,
  type EngineName,
  type Terrarium
} from "../terrarium";
import { PROCESS_HOOK_MS } from "./hooks";

/**
 * Atmosphere spaces are why people reach for a sandbox now: permissioned data that no relay carries, between a space's host, its members' PDSes and the apps that sync it. Terrarium's accounts have to host spaces as a real PDS does, so an app built against the sandbox works against the network. Cirrus's own black-box conformance suite is the judge, run against an account's PDS at its real address, with every party the protocol calls back (syncers, managing apps, foreign identities) living inside the sandbox as an app would.
 */

const INBOX = "inbox.conformance.internal";

/** A did:web host for a harness identity: one host each, since atproto's did:web has no paths. */
const hostFor = (role: string): string =>
  `${role.toLowerCase().replaceAll(/[^a-z0-9-]/gu, "-")}.identities.internal`;

/**
 * Where an implementation answers otherwise than the suite says it must, in the beta Terrarium runs: Terrarium runs each as it is, so an app sees what it would see on the network. Each is a fact about the implementation, not the sandbox, and a fix upstream fails the test until it's taken off the list.
 */
const DIFFERS: Record<EngineName, readonly { id: string; why: string }[]> = {
  cirrus: [],
  reference: [
    {
      id: "writes.delete-in-missing-space",
      why: "deleteRecord in a space that doesn't exist, or was deleted, answers 200, where its lexicon declares SpaceNotFound (0.0.0-spaces-alpha-20261124235736, and unchanged in the beta, 0.6.1)"
    }
  ]
};

/** The reference PDS runs from the built package, as it would for anyone using Terrarium. */
const REFERENCE_BUILT = existsSync(
  fileURLToPath(new URL("../../dist/reference-child.mjs", import.meta.url))
);

// Both implementations, against the same suite: what an app learns against one holds against the other.
describe.each<EngineName>(["cirrus", "reference"])(
  "atproto spaces on %s",
  (engine) => {
    let terrarium: Terrarium;
    let alice: Account;
    let report: RunReport;

    beforeAll(async () => {
      if (engine === "reference" && !REFERENCE_BUILT) {
        throw new Error(
          "dist/reference-child.mjs is missing: build with `vp pack` before testing the reference PDS."
        );
      }

      terrarium = await createTerrarium();
      alice = await terrarium.createAccount({ name: "alice", engine });

      const sandboxFetch: typeof fetch = async (input, init) =>
        terrarium.fetch(new Request(input, init));
      const identities = new KeypairIdentityProvider((role, didKey) => {
        const host = hostFor(role);
        const did = `did:web:${host}`;

        terrarium.mount(host, async (request) =>
          new URL(request.url).pathname === "/.well-known/did.json"
            ? Response.json(
                KeypairIdentityProvider.didDocument({ did, didKey })
              )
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
            implementation: engine,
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
        suiteVersion: "0.2.0",
        alphaBuild: ALPHA_BUILD
      });
    }, 600_000);

    afterAll(async () => {
      await terrarium.dispose();
    }, PROCESS_HOOK_MS);

    it("passes every check the spaces beta asks of a PDS, but where the implementation itself differs", () => {
      const failed = report.results.filter(
        ({ status }) => status === "fail" || status === "error"
      );

      // The details say why, if this fails.
      expect(
        failed.map(({ id, tier, status, detail }) => ({
          id,
          why: `${tier} (${status}): ${detail}`
        }))
      ).toEqual(
        DIFFERS[engine].map(({ id }) => ({ id, why: expect.any(String) }))
      );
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
  }
);
