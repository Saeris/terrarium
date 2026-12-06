import { Resolver } from "node:dns/promises";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { startDnsServer, type DnsServer } from "../dns";
import { createTerrarium, type Account, type Terrarium } from "../terrarium";
import { PROCESS_HOOK_MS } from "./hooks";
import { freePorts } from "./ports";

/**
 * A server that asks DNS itself, as the reference group host looks up who publishes an app's permission set or a space's type at the DNS servers it's given (`DNS_SERVERS`), has to find the sandbox's records there, over UDP, as it would find the real ones on the network: not have its lookups switched off, and not reach the real DNS. Held here, where CI runs, and not only where a group host is built (`groups.spec.ts`).
 */
describe("the sandbox's DNS server", () => {
  const ROOM = {
    lexicon: 1,
    id: "dev.terrarium.test.room",
    defs: {
      main: {
        type: "space",
        key: "any",
        collections: ["dev.terrarium.test.note"]
      }
    }
  } as const;
  let terrarium: Terrarium;
  let alice: Account;
  let dns: DnsServer;
  /** A resolver of the real DNS's, Node's own, pointed at the sandbox's server alone, and asking it once. */
  let resolver: Resolver;

  beforeAll(async () => {
    terrarium = await createTerrarium();
    alice = await terrarium.createAccount({ name: "alice" });
    await terrarium.publishLexicons("alice", [ROOM]);
    dns = await startDnsServer(terrarium, {
      host: "127.0.0.1",
      port: await freePorts(),
      from: "host:groups"
    });
    resolver = new Resolver({ timeout: 2000, tries: 1 });
    resolver.setServers([dns.address]);
  }, 120_000);

  afterAll(async () => {
    await dns?.close();
    await terrarium?.dispose();
  }, PROCESS_HOOK_MS);

  it("answers a domain's _lexicon record with the DID that publishes its lexicons, as over DNS-over-HTTPS", async () => {
    await expect(
      resolver.resolveTxt("_lexicon.test.terrarium.dev")
    ).resolves.toEqual([[`did=${alice.did}`]]);
  });

  it("answers a handle's _atproto record with its DID", async () => {
    await expect(
      resolver.resolveTxt(`_atproto.${alice.handle}`)
    ).resolves.toEqual([[`did=${alice.did}`]]);
  });

  // As the group host's proxy refuses a DNS-over-HTTPS lookup the sandbox doesn't own: a server pointed here finds the sandbox or nothing, never a real domain's own record.
  it("refuses whatever the sandbox doesn't own, and logs each refusal as from whoever asked", async () => {
    const mark = terrarium.events.mark("refusals");

    await expect(
      resolver.resolveTxt("_lexicon.example.com")
    ).rejects.toMatchObject({ code: "EREFUSED" });
    await expect(resolver.resolve4("plc.directory")).rejects.toMatchObject({
      code: "EREFUSED"
    });

    const requests = await terrarium.events.list({
      since: mark.seq,
      kinds: ["request"]
    });

    expect(
      requests.map((event) =>
        event.kind === "request"
          ? [event.from, event.to, event.data.status]
          : []
      )
    ).toEqual([
      ["host:groups", "refused", 502],
      ["host:groups", "refused", 502]
    ]);
  });

  it("logs what it answered as the sandbox's own lookup, as from whoever asked", async () => {
    const mark = terrarium.events.mark("answers");

    await resolver.resolveTxt("_lexicon.test.terrarium.dev");

    const [answered] = await terrarium.events.list({
      since: mark.seq,
      kinds: ["request"]
    });

    expect(answered).toMatchObject({
      from: "host:groups",
      to: "identity",
      data: {
        status: 200,
        lookup: { name: "_lexicon.test.terrarium.dev", did: alice.did }
      }
    });
  });
});
