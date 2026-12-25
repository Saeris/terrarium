import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { connect } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import {
  CompositeDidDocumentResolver,
  LocalActorResolver,
  PlcDidDocumentResolver,
  WellKnownHandleResolver
} from "@atcute/identity-resolver";
import type { Did, Nsid, SpaceRef } from "@atcute/lexicons/syntax";
import { MemoryStore, OAuthClient } from "@atcute/oauth-node-client";
import { XrpcSpaceCredentialResolver } from "@atcute/space-client/credentials";
import { SpaceReader } from "@atcute/space-client/reader";
import {
  createSyncerInbox,
  credentialGet,
  requestCredential,
  type CheckContext
} from "@getcirrus/space-conformance";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { storedSession, type StoredSession } from "../atcute";
import { provision, type GroupConfig } from "../config";
import { serviceAuth } from "../groups";
import { route, signIn, signInAsGroup } from "../playwright";
import { startServer, type Server } from "../server";
import {
  createTerrarium,
  type Account,
  type EngineName,
  type Group,
  type GroupHostConfig,
  type Terrarium
} from "../terrarium";
import type { GroupHostWorker } from "../engines/group-host-worker";
import { freePorts, sandboxPorts } from "./ports";
import { PROCESS_HOOK_MS } from "./hooks";

/**
 * Atmosphere Groups: a group is an account of its own on a group host, which is its PDS, the authority for its spaces, and its OAuth server. An app built against the sandbox has to find a group as it would on the network (its handle, its DID document naming the host, its declaration), see people join it, and sign in as it. Every test here runs against each kind of host Terrarium starts, as written against the host's network API alone, and only where one is given: a command, such as Bluesky's reference host, a Rust server the caller builds (README, "Atmosphere Groups"), and a Worker, from its built bundle and bindings. The console is the reference's, for either:
 *
 *     TERRARIUM_GROUP_HOST='["wsl","-d","Ubuntu","-e","/home/me/group-host/target/release/terrarium-group-host"]'
 *     TERRARIUM_GROUP_WORKER='{"script":"C:/src/my-host/dist/index.js","compatibilityDate":"2026-09-01","durableObjects":{"GROUP":"GroupDO"},"r2Buckets":["BLOBS"],"secrets":["SIGNING_KEY"]}'
 *     TERRARIUM_GROUP_CONSOLE='["node","C:/src/group-host/web/build"]'
 */

const parse = (name: string): unknown => {
  const value = process.env[name];

  return value === undefined || value === "" ? undefined : JSON.parse(value);
};

/** The reference PDS runs from the built package, as it would for anyone using Terrarium. */
const REFERENCE_BUILT = existsSync(
  fileURLToPath(new URL("../../dist/reference-child.mjs", import.meta.url))
);
const COMMAND = parse("TERRARIUM_GROUP_HOST") as string[] | undefined;
const WORKER = parse("TERRARIUM_GROUP_WORKER") as GroupHostWorker | undefined;
const CONSOLE = parse("TERRARIUM_GROUP_CONSOLE") as string[] | undefined;

/** A config's group whose menu, a record naming the group, is called `name`. */
const groupsWith = (name: string): Record<string, GroupConfig> => ({
  venue: {
    founder: "carol",
    records: (group) => [
      {
        collection: "com.example.menu",
        rkey: "self",
        record: { name, venue: group.did }
      }
    ]
  }
});

/** A kind of group host: how this suite starts it, where it's given, and how to give it where it isn't. */
interface HostKind {
  readonly kind: "command" | "worker";
  readonly host:
    | { readonly command: readonly string[] }
    | { readonly worker: GroupHostWorker }
    | undefined;
  readonly skipped: string;
}

const KINDS: readonly HostKind[] = [
  {
    kind: "command",
    host: COMMAND && { command: COMMAND },
    skipped:
      "set TERRARIUM_GROUP_HOST to the command that starts a group host built as the README says"
  },
  {
    kind: "worker",
    host: WORKER && { worker: WORKER },
    skipped:
      "set TERRARIUM_GROUP_WORKER to a built Worker group host's bundle and bindings, as JSON"
  }
];

/** The host at a port from `freePorts`, with a command's proxy at the next and the console at the one after. */
const groupHostOf =
  ({ host = { command: [] } }: HostKind) =>
  (port: number): GroupHostConfig => ({
    ...("command" in host
      ? { command: host.command, proxyPort: port + 1 }
      : host),
    ...(CONSOLE && { console: CONSOLE, consolePort: port + 2 }),
    port
  });

/** Where a command's proxy listens: this machine's loopback, or its address on the WSL network for a host in WSL, which is all a Linux process there reaches it at. */
const PROXY_ADDRESS =
  process.platform === "win32" && /^wsl(?:\.exe)?$/iu.test(COMMAND?.[0] ?? "")
    ? Object.entries(networkInterfaces())
        .filter(([name]) => name.startsWith("vEthernet (WSL"))
        .flatMap(([, addresses]) => addresses ?? [])
        .find(({ family, internal }) => family === "IPv4" && !internal)?.address
    : "127.0.0.1";

/** A 1×1 PNG, as an app uploads a picture. */
const PICTURE = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64"
);

const json = async <T>(response: Response): Promise<T> => {
  if (!response.ok) {
    throw new Error(
      `${response.url}: ${String(response.status)} ${await response.text()}`
    );
  }

  return (await response.json()) as T;
};

/** What a server answered: its status, and its body, as JSON where it is, which a failing step shows. */
interface Answer {
  readonly status: number;
  readonly said: unknown;
}

const answered = async (response: Response): Promise<Answer> => {
  const text = await response.text();

  try {
    return { status: response.status, said: JSON.parse(text) };
  } catch {
    return { status: response.status, said: text };
  }
};

/** Every record a sync of `reader`'s space finds, as `repo collection text`, and how it ended; a writer it couldn't sync shows as `repo outcome`. */
const syncedBy = async (
  reader: SpaceReader
): Promise<{ records: string[]; result: unknown }> => {
  const run = reader.sync();
  const records: string[] = [];

  for await (const outcome of run) {
    if (outcome.type !== "synced") {
      records.push(`${outcome.repo} ${outcome.type}`);
    } else if (outcome.result.type === "snapshot") {
      records.push(
        ...outcome.result.records.map(
          ({ collection, value }) =>
            `${outcome.repo} ${collection} ${typeof value["text"] === "string" ? value["text"] : ""}`
        )
      );
    }
  }

  return { records: records.toSorted(), result: run.result() };
};

/** atproto's memberspace policy, read by those it lists and written by them, and by anyone not listed when `publicWrite`. */
const memberspace = (publicWrite: boolean): Record<string, unknown> => ({
  $type: "com.atproto.memberspace.policy",
  publicWrite
});

/** What an authorization server's token endpoint answered. */
interface Tokens {
  readonly sub?: string;
  readonly member?: string;
  readonly scope?: string;
}

/**
 * An app's own OAuth client, as it would run on its server, put inside the sandbox at `host`: `/sign-in` sends the page to sign in as `identifier` (a person's handle, or a group's), `/callback` takes it back. `heard` is told what each token endpoint answered, which the client keeps to itself.
 */
const mountApp = (
  terrarium: Terrarium,
  host: string,
  scope: string,
  identifier: () => string,
  heard: (tokens: Tokens) => void = () => undefined
): OAuthClient => {
  const sandboxFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const response = await terrarium.fetch(request);

    if (new URL(request.url).pathname === "/oauth/token" && response.ok) {
      heard((await response.clone().json()) as Tokens);
    }

    return response;
  };
  const client = new OAuthClient({
    metadata: {
      client_id: `https://${host}/client-metadata.json`,
      client_name: "Example",
      redirect_uris: [`https://${host}/callback`],
      scope
    },
    actorResolver: new LocalActorResolver({
      handleResolver: new WellKnownHandleResolver({ fetch: sandboxFetch }),
      didDocumentResolver: new CompositeDidDocumentResolver({
        methods: { plc: new PlcDidDocumentResolver({ fetch: sandboxFetch }) }
      })
    }),
    stores: { sessions: new MemoryStore(), states: new MemoryStore() },
    fetch: sandboxFetch
  });

  terrarium.mount(host, async (request) => {
    const url = new URL(request.url);

    if (url.pathname === "/client-metadata.json") {
      return Response.json(client.metadata);
    }

    if (url.pathname === "/sign-in") {
      const { url: authorize } = await client.authorize({
        target: {
          type: "account",
          identifier: identifier() as `${string}.${string}`
        }
      });

      return Response.redirect(authorize.href, 302);
    }

    const { session } = await client.callback(url.searchParams);

    return new Response(`Signed in as ${session.did}`);
  });

  return client;
};

// oxlint-disable-next-line vitest/prefer-each -- each kind of host is skipped on its own where it isn't given, which `describe.each` can't do.
for (const host of KINDS) {
  const groupHost = groupHostOf(host);

  describe.skipIf(host.host === undefined)(
    `Atmosphere Groups, on a group host that's a ${host.kind}${host.host ? "" : ` (skipped: ${host.skipped})`}`,
    () => {
      describe("a group, found as the network finds one", () => {
        let terrarium: Terrarium;
        let alice: Account;
        let club: Group;
        /** The host's port. */
        let port: number;

        beforeAll(async () => {
          port = await freePorts();
          terrarium = await createTerrarium({ groupHost: groupHost(port) });
          alice = await terrarium.createAccount({ name: "alice" });
          club = await terrarium.createGroup({
            name: "club",
            founder: "alice",
            displayName: "The Club"
          });
        }, 180_000);

        afterAll(async () => {
          await terrarium?.dispose();
        }, PROCESS_HOOK_MS);

        it("resolves its handle to its DID, by the handle's own host and by DNS, as any resolver asks", async () => {
          const wellKnown = await terrarium.fetch(
            new Request(`https://${club.handle}/.well-known/atproto-did`)
          );

          expect(club.handle).toBe("club.groups.test");
          await expect(wellKnown.text()).resolves.toBe(club.did);

          const doh = await json<{ Answer?: { data: string }[] }>(
            await terrarium.fetch(
              new Request(
                `https://cloudflare-dns.com/dns-query?name=_atproto.${club.handle}&type=TXT`
              )
            )
          );

          expect(doh.Answer?.[0]?.data).toBe(`"did=${club.did}"`);
        });

        it("has a DID document naming the host as its PDS, so apps send its sign-in and reads there", async () => {
          const document = await json<{
            alsoKnownAs: string[];
            service: { id: string; serviceEndpoint: string }[];
          }>(
            await terrarium.fetch(
              new Request(`${terrarium.plcUrl}/${club.did}`)
            )
          );

          expect(document.alsoKnownAs).toContain(`at://${club.handle}`);
          expect(document.service).toContainEqual(
            expect.objectContaining({
              id: "#atproto_pds",
              serviceEndpoint: "https://groups.terrarium.test"
            })
          );
        });

        // Indexers such as Contrail learn a handle from Slingshot, and list a group it doesn't know by its DID.
        it("is known to Slingshot by its handle and its DID, with its host as its PDS", async () => {
          const document = await json<{
            verificationMethod: { id: string; publicKeyMultibase: string }[];
          }>(
            await terrarium.fetch(
              new Request(`${terrarium.plcUrl}/${club.did}`)
            )
          );
          const expected = {
            did: club.did,
            handle: club.handle,
            pds: "https://groups.terrarium.test",
            signing_key: document.verificationMethod.find(({ id }) =>
              id.endsWith("#atproto")
            )?.publicKeyMultibase
          };

          const answers = await Promise.all(
            [club.handle, club.did].map(async (identifier) => {
              const answer = await terrarium.fetch(
                new Request(
                  `https://slingshot.microcosm.blue/xrpc/com.bad-example.identity.resolveMiniDoc?identifier=${identifier}`
                )
              );

              return { status: answer.status, said: await answer.json() };
            })
          );

          expect(answers).toEqual([
            { status: 200, said: expected },
            { status: 200, said: expected }
          ]);
        });

        // A project keeps every port it uses in a range of its own, clear of other work on the machine: the host's proxy took any free one, such as 64619. A Worker's requests reach the sandbox through Miniflare, with no proxy.
        it.runIf(host.kind === "command")(
          "sends the host's requests through a proxy on the port it was given",
          async () => {
            const socket = connect({ host: PROXY_ADDRESS, port: port + 1 });

            try {
              const answer = await new Promise<string>((resolve, reject) => {
                socket.once("error", reject);
                socket.once("data", (data: Buffer) => {
                  resolve(data.toString("latin1"));
                });
                // As the host asks for the PLC directory.
                socket.write(
                  "CONNECT plc.directory:443 HTTP/1.1\r\nHost: plc.directory:443\r\n\r\n"
                );
              });

              expect(answer).toMatch(/^HTTP\/1\.1 200 Connection Established/u);
            } finally {
              socket.destroy();
            }
          }
        );

        // Its console reaches it there, and a project keeps every port it uses in a range of its own: Miniflare took any free one.
        it.runIf(host.kind === "worker")(
          "answers on this machine at the port it was given",
          async () => {
            const health = await fetch(
              `http://127.0.0.1:${String(port)}/xrpc/_health`
            );

            expect(health.status).toBe(200);
          }
        );

        it("declares itself a group in its public repo, which is how apps discover groups", async () => {
          const declaration = await terrarium.fetch(
            new Request(
              `${club.endpoint}/xrpc/com.atproto.repo.getRecord?repo=${club.did}&collection=org.atgrp.declaration&rkey=self`
            )
          );

          expect(declaration.status).toBe(200);
          expect(terrarium.groups()).toEqual([
            {
              name: "club",
              did: club.did,
              handle: club.handle,
              endpoint: club.endpoint,
              founder: "alice"
            }
          ]);
          expect(alice.did).toMatch(/^did:plc:/u);
        });

        // What an app publishes as a group, such as a business's menu, is in the group's public repo, which no space's group token reaches: a fixture is written there as the founder's app would write it, signed in as the group.
        it("is seeded in its public repo as its founder's app writes it, replacing a record already there", async () => {
          const [seeded] = await terrarium.seedGroup("club", [
            {
              collection: "com.example.menu",
              rkey: "self",
              record: { name: "Spring" }
            }
          ]);

          expect(seeded?.uri).toBe(`at://${club.did}/com.example.menu/self`);
          // Again, changed, as a config's records are written every time a sandbox starts.
          await terrarium.seedGroup("club", [
            {
              collection: "com.example.menu",
              rkey: "self",
              record: { name: "Summer" }
            }
          ]);

          const read = await terrarium.fetch(
            new Request(
              `${club.endpoint}/xrpc/com.atproto.repo.getRecord?repo=${club.did}&collection=com.example.menu&rkey=self`
            )
          );

          await expect(read.json()).resolves.toMatchObject({
            value: { name: "Summer" }
          });
        });

        it("carries its public repo's commits on Jetstream, as a relay carries a group's", async () => {
          const socket = terrarium.connect(
            `${terrarium.jetstreamUrl}?wantedCollections=org.atgrp.declaration`
          );
          const events: { did: string; commit?: { collection: string } }[] = [];

          socket.onmessage = ({ data }) => {
            events.push(JSON.parse(data) as (typeof events)[number]);
          };
          await new Promise<void>((resolve) => {
            socket.onopen = resolve;
          });

          const band = await terrarium.createGroup({
            name: "band",
            founder: "alice"
          });

          await expect
            .poll(() =>
              events.map(
                ({ did, commit }) => `${did} ${commit?.collection ?? ""}`
              )
            )
            .toContain(`${band.did} org.atgrp.declaration`);
          socket.close();
        });
      });

      describe("joining a group", () => {
        let terrarium: Terrarium;
        let alice: Account;
        let bob: Account;
        let carol: Account;

        /** Call a host method as `account`, with service auth from its own PDS, as its app would. */
        const asPerson = async <T>(
          account: Account,
          lxm: string,
          params: Record<string, string>
        ): Promise<T> => {
          const token = await serviceAuth(
            {
              fetch: async (request) => terrarium.fetch(request),
              host: "https://groups.terrarium.test",
              did: "did:web:groups.terrarium.test"
            },
            account,
            lxm
          );

          return json<T>(
            await terrarium.fetch(
              new Request(
                `https://groups.terrarium.test/xrpc/${lxm}?${new URLSearchParams(params).toString()}`,
                {
                  headers: { authorization: `Bearer ${token}` }
                }
              )
            )
          );
        };

        /** The groups `account` is in, as the host tells their own app. */
        const groupsOf = async (account: Account): Promise<string[]> =>
          (
            await asPerson<{ groups: { did: string }[] }>(
              account,
              "org.atgrp.internal.getActorGroups",
              {
                actor: account.did
              }
            )
          ).groups.map(({ did }) => did);

        /** `account`'s own request to join `group`, while it waits. */
        const requestOf = async (
          account: Account,
          group: Group
        ): Promise<unknown> =>
          (
            await asPerson<{ request?: unknown }>(
              account,
              "org.atgrp.internal.getJoinRequest",
              { group: group.did }
            )
          ).request;

        /** What the host tells `account` about their own place in `group`: a member, and whether they've accepted, by their confirmation. */
        const viewerOf = async (
          account: Account,
          group: Group
        ): Promise<{ member: boolean; accepted?: boolean }> => {
          const { member, accepted } = (
            await asPerson<{
              group: { viewer: { member: boolean; accepted?: boolean } };
            }>(account, "org.atgrp.internal.getGroup", { group: group.did })
          ).group.viewer;

          return { member, ...(accepted !== undefined && { accepted }) };
        };

        /** Whether `account`'s own repo, at their own PDS, holds their side of a membership of `group`. */
        const confirmed = async (
          account: Account,
          group: Group
        ): Promise<boolean> => {
          const { accessJwt } = await json<{ accessJwt: string }>(
            await terrarium.fetch(
              new Request(
                `${account.endpoint}/xrpc/com.atproto.server.createSession`,
                {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    identifier: account.did,
                    password: account.password
                  })
                }
              )
            )
          );
          const found = await terrarium.fetch(
            new Request(
              `${account.endpoint}/xrpc/com.atproto.space.getRecord?${new URLSearchParams(
                {
                  space: `at:space/${group.did}/org.atgrp.members/self`,
                  repo: account.did,
                  collection: "org.atgrp.confirmation",
                  rkey: "self"
                }
              ).toString()}`,
              { headers: { authorization: `Bearer ${accessJwt}` } }
            )
          );

          return found.ok;
        };

        beforeAll(async () => {
          terrarium = await createTerrarium({
            groupHost: groupHost(await freePorts())
          });
          alice = await terrarium.createAccount({ name: "alice" });
          bob = await terrarium.createAccount({ name: "bob" });
          carol = await terrarium.createAccount({ name: "carol" });
        }, 180_000);

        afterAll(async () => {
          await terrarium?.dispose();
        }, PROCESS_HOOK_MS);

        it("lets someone in at once under an open policy, so an app can show them as a member straight away", async () => {
          const open = await terrarium.createGroup({
            name: "open",
            founder: "alice",
            joinPolicy: "open"
          });

          await expect(groupsOf(bob)).resolves.not.toContain(open.did);
          await expect(terrarium.joinGroup("open", "bob")).resolves.toBe(
            "admitted"
          );
          await expect(groupsOf(bob)).resolves.toContain(open.did);
        });

        it("has them wait under an approval policy until a member admits them, so an app shows a pending request, not a membership", async () => {
          const guild = await terrarium.createGroup({
            name: "guild",
            founder: "alice",
            joinPolicy: "approval"
          });

          await expect(terrarium.joinGroup("guild", "carol")).resolves.toBe(
            "pending"
          );
          await expect(requestOf(carol, guild)).resolves.toBeDefined();
          await expect(groupsOf(carol)).resolves.not.toContain(guild.did);

          await terrarium.admit("guild", "carol");

          await expect(groupsOf(carol)).resolves.toContain(guild.did);
          await expect(requestOf(carol, guild)).resolves.toBeUndefined();
        });

        it("makes a group with its roles and members in one call, each member holding the roles it was given", async () => {
          const crew = await terrarium.createGroup({
            name: "crew",
            founder: "alice",
            roles: [
              {
                id: "captain",
                displayName: "Captain",
                permissions: ["repo:com.example.post"],
                canAssign: []
              }
            ],
            members: { bob: ["captain"], carol: [] }
          });
          // Read as the founder: a host may show a member who hasn't confirmed their side only to whoever manages memberships, as Atmosphere Groups has a confirmation gate who appears in the roster.
          const listed = await asPerson<{
            members: { actor: { did: string }; roles: { role: string }[] }[];
          }>(alice, "org.atgrp.internal.listMembers", { group: crew.did });
          const rolesOf = (account: Account): string[] | undefined =>
            listed.members
              .find(({ actor }) => actor.did === account.did)
              ?.roles.map(({ role }) => role)
              .toSorted();

          expect(rolesOf(bob)).toEqual(["captain", "member"]);
          expect(rolesOf(carol)).toEqual(["member"]);
        });

        // In an open group, asking to join is being let in, so each member's roles change a membership that's already there, which a host refuses to make again in words of its own.
        it("makes an open group with its members' roles, though asking to join has let them in already", async () => {
          const band = await terrarium.createGroup({
            name: "band",
            founder: "alice",
            joinPolicy: "open",
            roles: [
              {
                id: "poster",
                permissions: ["repo:com.example.post"],
                canAssign: []
              }
            ],
            members: { bob: ["poster"] }
          });
          // Read as the founder, for the same reason as above.
          const listed = await asPerson<{
            members: { actor: { did: string }; roles: { role: string }[] }[];
          }>(alice, "org.atgrp.internal.listMembers", { group: band.did });

          expect(
            listed.members
              .find(({ actor }) => actor.did === bob.did)
              ?.roles.map(({ role }) => role)
              .toSorted()
          ).toEqual(["member", "poster"]);
        });

        // An invite-only group refuses anyone asking to join, and a host takes a membership only for someone who asked, so its members get in by the group inviting them and redeeming it. A business's staff group is made this way: nobody walks in.
        it("makes an invite-only group with its members' roles, each let in by an invite", async () => {
          const staff = await terrarium.createGroup({
            name: "staff",
            founder: "alice",
            joinPolicy: "invite",
            roles: [{ id: "bartender", canAssign: [] }],
            members: { bob: ["bartender"], carol: [] }
          });
          // Read as the founder, for the same reason as above.
          const listed = await asPerson<{
            members: { actor: { did: string }; roles: { role: string }[] }[];
          }>(alice, "org.atgrp.internal.listMembers", { group: staff.did });
          const rolesOf = (account: Account): string[] | undefined =>
            listed.members
              .find(({ actor }) => actor.did === account.did)
              ?.roles.map(({ role }) => role)
              .toSorted();

          expect(rolesOf(bob)).toEqual(["bartender", "member"]);
          expect(rolesOf(carol)).toEqual(["member"]);
          // Still closed to anyone else.
          await terrarium.createAccount({ name: "outsider" });
          await expect(
            terrarium.joinGroup("staff", "outsider")
          ).rejects.toThrow(/JoinClosed/u);
          // Until the group invites them: an invite is the way in, whatever the policy.
          const invited = await terrarium.invite("staff", "outsider");

          await expect(
            terrarium.joinGroup("staff", "outsider", invited)
          ).resolves.toBe("admitted");
        });

        // A membership is two records: the group's, and the member's own confirmation in their own repo, which only their app can write. An admin who admits someone writes the first alone, so an app under test that writes the second once someone's in has to find it missing.
        it("admits a member with the group's side of their membership alone, leaving their own side for their app to write", async () => {
          const circle = await terrarium.createGroup({
            name: "circle",
            founder: "alice",
            joinPolicy: "approval",
            members: { bob: [] }
          });

          await terrarium.joinGroup("circle", "carol");
          await terrarium.admit("circle", "carol");

          // Both are in, as the group wrote, and neither has said so.
          await expect(viewerOf(bob, circle)).resolves.toEqual({
            member: true,
            accepted: false
          });
          await expect(viewerOf(carol, circle)).resolves.toEqual({
            member: true,
            accepted: false
          });
          await expect(confirmed(bob, circle)).resolves.toBe(false);
          await expect(confirmed(carol, circle)).resolves.toBe(false);
          // The founder made the group through their own app, which wrote theirs.
          await expect(confirmed(alice, circle)).resolves.toBe(true);

          await terrarium.confirmMembership("circle", "carol");

          await expect(confirmed(carol, circle)).resolves.toBe(true);
          await expect
            .poll(async () => viewerOf(carol, circle))
            .toEqual({ member: true, accepted: true });
        });
      });

      describe.skipIf(CONSOLE === undefined)(
        `an app signing in as a group${CONSOLE === undefined ? " (skipped: set TERRARIUM_GROUP_CONSOLE to the command that starts the host's console)" : ""}`,
        () => {
          const APP = "groupapp.example.internal";
          const POST = "com.example.post";
          /** The app's own permission set, published in the sandbox as it would be at example.com: the host reads it to know what it asks for. */
          const authPost = {
            lexicon: 1,
            id: "com.example.authPost",
            defs: {
              main: {
                type: "permission-set",
                title: "Posts",
                detail: "Write posts as the group.",
                permissions: [
                  { type: "permission", resource: "repo", collection: [POST] }
                ]
              }
            }
          };
          /** The same set without its `detail`, which atproto lets a permission set leave out. */
          const { detail: _, ...undetailed } = authPost.defs.main;
          const authTerse = {
            ...authPost,
            id: "com.example.authTerse",
            defs: { main: undetailed }
          };
          let terrarium: Terrarium;
          let browser: Browser;
          let bob: Account;
          let carol: Account;
          let club: Group;
          let client: OAuthClient;
          /** What the host's token endpoint answered, last. */
          let tokens: Tokens = {};

          beforeAll(async () => {
            terrarium = await createTerrarium({
              groupHost: groupHost(await freePorts())
            });
            await terrarium.createAccount({ name: "alice" });
            await terrarium.createAccount({
              name: "lexicons",
              handle: "lexicons.example.dev"
            });
            await terrarium.publishLexicons("lexicons", [authPost, authTerse]);
            bob = await terrarium.createAccount({ name: "bob" });
            carol = await terrarium.createAccount({ name: "carol" });
            club = await terrarium.createGroup({
              name: "club",
              founder: "alice",
              roles: [
                { id: "poster", permissions: [`repo:${POST}`], canAssign: [] }
              ],
              members: { bob: ["poster"], carol: [] }
            });

            client = mountApp(
              terrarium,
              APP,
              `atproto include:${authPost.id}`,
              () => club.handle,
              (said) => {
                tokens = said;
              }
            );
            browser = await chromium.launch();
          }, 180_000);

          afterAll(async () => {
            await browser?.close();
            await terrarium?.dispose();
          }, PROCESS_HOOK_MS);

          /** `member` signs an app (this suite's, unless another is given) in as the club, in a browser of their own: the app's session as the club. */
          const signInAsClub = async (
            member: Account,
            app = APP,
            appClient = client
          ): Promise<Awaited<ReturnType<OAuthClient["restore"]>>> => {
            const context = await browser.newContext();

            try {
              await route(context, terrarium);

              const page = await context.newPage();

              await page.goto(`https://${app}/sign-in`);
              await signInAsGroup(page, member, club);
              await expect(page.locator("body").innerText()).resolves.toBe(
                `Signed in as ${club.did}`
              );

              return await appClient.restore(club.did);
            } finally {
              await context.close();
            }
          };

          /** `member` signs the app in as the club, and the app writes a post as the club with what it was given. */
          const signInAndPost = async (member: Account): Promise<Response> =>
            (await signInAsClub(member)).handle(
              "/xrpc/com.atproto.repo.createRecord",
              {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  repo: club.did,
                  collection: POST,
                  record: {
                    $type: POST,
                    text: `from ${member.handle}`,
                    createdAt: new Date().toISOString()
                  }
                })
              }
            );

          const granted = (): string[] => (tokens.scope ?? "").split(" ");
          const grantsPosts = (): boolean =>
            granted().some((scope) => scope.startsWith(`repo:${POST}`));

          it("signs an app in as the group through its host and the member's own PDS, and the app writes as the group with what the member's role allows", async () => {
            const written = await signInAndPost(bob);

            // The session is the group's, approved by bob, whose name the host gives beside it.
            expect(tokens).toMatchObject({ sub: club.did, member: bob.did });
            // The app asked for its own permission set, published in the sandbox; bob's role holds what it names.
            expect(grantsPosts()).toBe(true);
            expect({
              status: written.status,
              said: await written.text()
            }).toMatchObject({ status: 200 });
          }, 120_000);

          // An app's permission set is its author's to word, and atproto asks for no `detail`. The reference host fails to answer its console about such an app since 0.16.0 (8de8b58), and the console says the request has expired: expected to fail there, so this test says when it's mended.
          it(
            "signs in an app whose permission set has no detail",
            { fails: host.kind === "command", timeout: 120_000 },
            async () => {
              const TERSE = "terse.example.internal";
              const terse = mountApp(
                terrarium,
                TERSE,
                `atproto include:${authTerse.id}`,
                () => club.handle
              );

              await expect(
                signInAsClub(bob, TERSE, terse)
              ).resolves.toBeDefined();
            }
          );

          // Only a sign-in at the host makes a session as a group, so what the app stored of one is all a test has to see what the app may do as the group, or whether the host still honours it.
          it("lets a test act as the group with the session the app stored, held to what the member's role allows", async () => {
            const stores = vi.spyOn(MemoryStore.prototype, "set");

            await signInAsClub(bob);

            const stored = stores.mock.calls
              .map(([, value]) => value as StoredSession)
              .findLast((value) => "tokenSet" in value);

            stores.mockRestore();

            if (stored === undefined) {
              throw new Error("The app stored no session.");
            }

            const asClub = storedSession(terrarium, stored);
            const write = async (collection: string): Promise<number> =>
              (
                await asClub("/xrpc/com.atproto.repo.createRecord", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    repo: club.did,
                    collection,
                    record: {
                      $type: collection,
                      text: "from the stored session",
                      createdAt: new Date().toISOString()
                    }
                  })
                })
              ).status;

            await expect(write(POST)).resolves.toBe(200);
            await expect(write("com.example.other")).resolves.toBe(403);
          }, 120_000);

          // A deployed host's proxy sends every path but the host's own to its console, at the host's address, so apps link there: atmo.rsvp's "Make a group" goes to `/new`, and its "Manage at" to `/g/<handle>`.
          it("answers a link to a console page at the host's address, and still serves the host's own paths there", async () => {
            const context = await browser.newContext();

            try {
              await route(context, terrarium);

              const page = await context.newPage();

              for (const path of ["/new", `/g/${club.handle}`]) {
                // oxlint-disable-next-line eslint/no-await-in-loop -- one page, one link after another.
                const opened = await page.goto(
                  `https://groups.terrarium.test${path}`
                );

                expect({ status: opened?.status(), url: page.url() }).toEqual({
                  status: 200,
                  // The console's own address, where its sign-in and session are: it can't be an OAuth client at a .test name.
                  url: `https://groups.internal${path}`
                });
              }

              const health = await terrarium.fetch(
                new Request("https://groups.terrarium.test/xrpc/_health")
              );

              await expect(health.json()).resolves.toHaveProperty("version");
            } finally {
              await context.close();
            }
          }, 60_000);

          // Apps show a group's pictures, such as those on its events, from Bluesky's image CDN, as they do a person's: every one was broken.
          it("shows a picture the app uploaded as the group at Bluesky's image CDN address, from its host", async () => {
            const PICTURES = "pictures.example.internal";
            // An app that uploads pictures too, which the host grants beside the posts bob's role lets it write.
            const pictures = mountApp(
              terrarium,
              PICTURES,
              `atproto include:${authPost.id} blob:image/*`,
              () => club.handle
            );
            const session = await signInAsClub(bob, PICTURES, pictures);
            const uploaded = await session.handle(
              "/xrpc/com.atproto.repo.uploadBlob",
              {
                method: "POST",
                headers: { "content-type": "image/png" },
                body: PICTURE
              }
            );

            expect({
              status: uploaded.status,
              said: await uploaded.clone().text()
            }).toMatchObject({ status: 200 });

            const { blob } = (await uploaded.json()) as {
              blob: { ref: { $link: string } };
            };
            // Kept, as a PDS keeps a blob a record uses.
            const posted = await session.handle(
              "/xrpc/com.atproto.repo.createRecord",
              {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  repo: club.did,
                  collection: POST,
                  record: {
                    $type: POST,
                    text: "with a picture",
                    image: blob,
                    createdAt: new Date().toISOString()
                  }
                })
              }
            );

            expect({
              status: posted.status,
              said: await posted.text()
            }).toMatchObject({ status: 200 });

            const picture = await terrarium.fetch(
              new Request(
                `https://cdn.bsky.app/img/feed_fullsize/plain/${club.did}/${blob.ref.$link}@jpeg`
              )
            );

            expect(picture.status).toBe(200);
            expect(picture.headers.get("content-type")).toBe("image/png");
            expect(Buffer.from(await picture.arrayBuffer())).toEqual(PICTURE);
          }, 120_000);

          it("narrows what the app gets to the approving member's roles, and the host refuses what they don't hold", async () => {
            const written = await signInAndPost(carol);

            expect(tokens).toMatchObject({ sub: club.did, member: carol.did });
            expect(grantsPosts()).toBe(false);
            expect(written.status).toBeGreaterThanOrEqual(400);
          }, 120_000);
        }
      );

      describe.skipIf(!REFERENCE_BUILT)(
        `members on either PDS${REFERENCE_BUILT ? "" : " (skipped: build Terrarium with `vp pack` for the reference PDS)"}`,
        () => {
          const APP = "joiner.example.internal";
          let terrarium: Terrarium;
          let browser: Browser;
          let club: Group;
          const members: Partial<Record<EngineName, Account>> = {};
          const clients: Partial<Record<EngineName, OAuthClient>> = {};

          beforeAll(async () => {
            terrarium = await createTerrarium({
              groupHost: groupHost(await freePorts())
            });
            await terrarium.createAccount({ name: "alice" });
            club = await terrarium.createGroup({
              name: "club",
              founder: "alice",
              joinPolicy: "open"
            });
            members.cirrus = await terrarium.createAccount({ name: "erin" });
            members.reference = await terrarium.createAccount({
              name: "frank",
              engine: "reference"
            });

            for (const engine of ["cirrus", "reference"] as const) {
              clients[engine] = mountApp(
                terrarium,
                `${engine}.${APP}`,
                // What a groups app asks of a person's own PDS: Atmosphere Groups' permission set, which the PDS looks up where atgrp.org publishes it.
                "atproto include:org.atgrp.authParticipate",
                () => members[engine]?.handle ?? ""
              );
            }

            browser = await chromium.launch();
          }, 240_000);

          afterAll(async () => {
            await browser?.close();
            await terrarium?.dispose();
          }, PROCESS_HOOK_MS);

          it.each(["cirrus", "reference"] as const)(
            "takes the groups permission set on %s, asks to join through the member's PDS, and writes their confirmation into the group's members space",
            async (engine) => {
              const member = members[engine];
              const client = clients[engine];

              if (!member || !client) {
                throw new Error(`No ${engine} member.`);
              }

              const context = await browser.newContext();

              try {
                await route(context, terrarium);

                const page = await context.newPage();

                await page.goto(`https://${engine}.${APP}/sign-in`);
                await signIn(page, member);
                await expect(page.locator("body").innerText()).resolves.toBe(
                  `Signed in as ${member.did}`
                );
              } finally {
                await context.close();
              }

              const session = await client.restore(member.did);
              // Proxied by the member's PDS to the host, with service auth it signs, as a groups app asks.
              const joined = await session.handle(
                "/xrpc/org.atgrp.requestJoin",
                {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    "atproto-proxy": "did:web:groups.terrarium.test#atgrp"
                  },
                  body: JSON.stringify({ group: club.did })
                }
              );

              expect({
                status: joined.status,
                said: await joined.text()
              }).toMatchObject({ status: 200 });

              // The member's side of the membership, in their own repo in a space whose authority is the host.
              const confirmed = await session.handle(
                "/xrpc/com.atproto.space.putRecord",
                {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    repo: member.did,
                    space: `at:space/${club.did}/org.atgrp.members/self`,
                    collection: "org.atgrp.confirmation",
                    rkey: "self",
                    record: {
                      $type: "org.atgrp.confirmation",
                      createdAt: new Date().toISOString()
                    }
                  })
                }
              );

              expect({
                status: confirmed.status,
                said: await confirmed.text()
              }).toMatchObject({ status: 200 });
            },
            120_000
          );
        }
      );

      /**
       * A group's inbox: a space under the group's account that accounts outside the group write in and only the group's people read, by atproto's own means, a `com.atproto.memberspace.policy` with `publicWrite`, as a person's own inbox is (Atmosphere Groups keeps invites in one). Each step is what a real user meets next, and reports its own failure: a step that needs the inbox says so when there's none, and one that doesn't still runs.
       */
      describe.skipIf(CONSOLE === undefined)(
        `a group's inbox, which accounts outside it write in and only its people read${CONSOLE === undefined ? " (skipped: set TERRARIUM_GROUP_CONSOLE to the command that starts the host's console)" : ""}`,
        () => {
          const INBOX = "com.example.inbox";
          const LETTER = "com.example.letter";
          const SYNCER = "syncer.example.internal";
          /** The inbox's space type and the letters in it, the suite's own types, published in the sandbox as an app publishes its own, so a PDS and the host can read what they are. */
          const LEXICONS = [
            {
              lexicon: 1,
              id: INBOX,
              defs: {
                main: { type: "space", key: "any", collections: [LETTER] }
              }
            },
            {
              lexicon: 1,
              id: LETTER,
              defs: {
                main: {
                  type: "record",
                  key: "tid",
                  record: {
                    type: "object",
                    required: ["text", "createdAt"],
                    properties: {
                      text: { type: "string" },
                      createdAt: { type: "string", format: "datetime" }
                    }
                  }
                }
              }
            }
          ];
          /** What the app asks of the group: to make inboxes and change them, to read them, and to write letters as the group in others'. The host gives each member's session what their roles hold of it. */
          const SCOPE = [
            "atproto",
            `space:${INBOX}?manage=create`,
            `space:${INBOX}?manage=update`,
            `space:${INBOX}?action=read`,
            `space:${INBOX}?authority=*&collection=${LETTER}&action=create`
          ].join(" ");
          let terrarium: Terrarium;
          let browser: Browser;
          let club: Group;
          /** The founder, an admin. */
          let alice: Account;
          /** A member whose role makes spaces and reads inboxes across the group. */
          let bob: Account;
          /** A member and no more. */
          let carol: Account;
          /** A member and no more, whom the inbox's own member list lets read. */
          let dave: Account;
          /** Outside the group: erin writes to it, frank too, and gina is on an allow list. */
          let erin: Account;
          let frank: Account;
          let gina: Account;
          let syncer: ReturnType<typeof createSyncerInbox>;
          /** The inbox, once step 1 has made it. */
          let inbox: string | undefined;
          /** Erin's letter in it, once step 2 has written it. */
          let letter: { rkey: string; text: string } | undefined;

          const madeInbox = (): string => {
            if (inbox === undefined) {
              throw new Error("Step 1 made no inbox, which this step needs.");
            }

            return inbox;
          };

          const sandboxFetch: typeof fetch = async (input, init) =>
            terrarium.fetch(input, init);

          /** The conformance suite's view of the server at `origin`, for its credential calls. */
          const at = (origin: string): CheckContext => ({
            target: { origin, did: club.did, plcDirectory: terrarium.plcUrl },
            fetch: sandboxFetch,
            state: new Map(),
            log: () => undefined
          });

          const sessions = new Map<
            string,
            Promise<Awaited<ReturnType<OAuthClient["restore"]>>>
          >();

          /** `member`'s app, signed in as the club, once: an app of its own for each member, since an app keeps one session for each account, and the club is one account. */
          const asClub = async (
            member: Account
          ): Promise<Awaited<ReturnType<OAuthClient["restore"]>>> => {
            const found =
              sessions.get(member.name) ??
              (async () => {
                const app = `${member.name}.inbox.example.internal`;
                const client = mountApp(
                  terrarium,
                  app,
                  SCOPE,
                  () => club.handle
                );
                const context = await browser.newContext();

                try {
                  await route(context, terrarium);

                  const page = await context.newPage();

                  await page.goto(`https://${app}/sign-in`);
                  await signInAsGroup(page, member, club);
                  await expect(page.locator("body").innerText()).resolves.toBe(
                    `Signed in as ${club.did}`
                  );

                  return await client.restore(club.did);
                } finally {
                  await context.close();
                }
              })();

            sessions.set(member.name, found);

            return found;
          };

          /** Call `nsid` as the club, through `member`'s app: a procedure with `input`, or a query with `params`. */
          const callAsClub = async (
            member: Account,
            nsid: string,
            {
              input,
              params
            }: { input?: unknown; params?: Record<string, string> }
          ): Promise<Answer> =>
            answered(
              await (
                await asClub(member)
              ).handle(
                `/xrpc/${nsid}${params ? `?${new URLSearchParams(params).toString()}` : ""}`,
                input === undefined
                  ? {}
                  : {
                      method: "POST",
                      headers: { "content-type": "application/json" },
                      body: JSON.stringify(input)
                    }
              )
            );

          /** Call `nsid` as `account` itself, at its own PDS, signed in with its password. */
          const callAsSelf = async (
            account: Account,
            nsid: string,
            {
              input,
              params
            }: { input?: unknown; params?: Record<string, string> }
          ): Promise<Answer> => {
            const { accessJwt } = await json<{ accessJwt: string }>(
              await sandboxFetch(
                `${account.endpoint}/xrpc/com.atproto.server.createSession`,
                {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    identifier: account.did,
                    password: account.password
                  })
                }
              )
            );

            return answered(
              await sandboxFetch(
                `${account.endpoint}/xrpc/${nsid}${params ? `?${new URLSearchParams(params).toString()}` : ""}`,
                input === undefined
                  ? { headers: { authorization: `Bearer ${accessJwt}` } }
                  : {
                      method: "POST",
                      headers: {
                        authorization: `Bearer ${accessJwt}`,
                        "content-type": "application/json"
                      },
                      body: JSON.stringify(input)
                    }
              )
            );
          };

          /** `account` writes a letter in `space`, in its own repo at its own PDS, as any app writes in someone else's space: what its PDS answered, and the letter. */
          const writeLetter = async (
            account: Account,
            space: string
          ): Promise<{
            written: Answer;
            letter: { rkey: string; text: string };
          }> => {
            const text = `from ${account.handle}`;
            const written = await callAsSelf(
              account,
              "com.atproto.space.createRecord",
              {
                input: {
                  repo: account.did,
                  space,
                  collection: LETTER,
                  record: {
                    $type: LETTER,
                    text,
                    createdAt: new Date().toISOString()
                  }
                }
              }
            );
            const { uri = "" } = (written.said ?? {}) as { uri?: string };

            return {
              written,
              letter: { rkey: uri.split("/").at(-1) ?? "", text }
            };
          };

          /** The statuses the host answered `account`'s PDS telling it of a write (`notifyRepoUpdate`) since `mark`, once it has told it at all. */
          const told = async (
            mark: number,
            account: Account
          ): Promise<number[]> => {
            let statuses: number[] = [];

            await expect
              .poll(
                async () => {
                  statuses = (
                    await terrarium.events.list({
                      since: mark,
                      kinds: ["request"],
                      component: `pds:${account.name}`,
                      limit: 1000
                    })
                  ).flatMap((event) =>
                    event.kind === "request" &&
                    event.from === `pds:${account.name}` &&
                    event.data.xrpc === "com.atproto.space.notifyRepoUpdate"
                      ? [event.data.status ?? 0]
                      : []
                  );

                  return statuses.length;
                },
                { timeout: 15_000 }
              )
              .toBeGreaterThan(0);

            return statuses;
          };

          /** A delegation token's worth: whether, exchanged at the host for a credential, it reads erin's letter at her PDS, and what was said where it stopped. */
          const readsWith = async (
            token: Answer,
            space: string
          ): Promise<{ reads: boolean; said: string }> => {
            const { token: delegationToken } = (token.said ?? {}) as {
              token?: string;
            };

            if (letter === undefined) {
              return { reads: false, said: "Step 2 wrote no letter to read." };
            }

            if (delegationToken === undefined) {
              return {
                reads: false,
                said: `getDelegationToken: ${String(token.status)} ${JSON.stringify(token.said)}`
              };
            }

            const { result, credential } = await requestCredential(
              at(club.endpoint),
              space,
              { delegationToken }
            );

            if (credential === undefined) {
              return {
                reads: false,
                said: `authorizeSpaceSync: ${String(result.status)} ${JSON.stringify(result.json)}`
              };
            }

            const read = await credentialGet(
              at(erin.endpoint),
              credential,
              "com.atproto.space.getRecord",
              { space, repo: erin.did, collection: LETTER, rkey: letter.rkey }
            );
            const { value } = (read.json ?? {}) as {
              value?: { text?: string };
            };

            return {
              reads: read.status === 200 && value?.text === letter.text,
              said: `getRecord: ${String(read.status)} ${JSON.stringify(read.json)}`
            };
          };

          /** Whether `member` reads erin's letter through the group, by a session as the club, and in their own name, by their own PDS's delegation token. */
          const readingOf = async (
            member: Account,
            through: "group" | "self"
          ): Promise<{ reads: boolean; said: string }> => {
            const space = madeInbox();
            const params = { space };

            try {
              return await readsWith(
                through === "group"
                  ? await callAsClub(
                      member,
                      "com.atproto.space.getDelegationToken",
                      { params }
                    )
                  : await callAsSelf(
                      member,
                      "com.atproto.space.getDelegationToken",
                      { params }
                    ),
                space
              );
            } catch (error) {
              return { reads: false, said: String(error) };
            }
          };

          /** The repos in `space`'s writer set, as the group reads it with a credential of its own, through alice's app. */
          const writersOf = async (space: string): Promise<string[]> => {
            const token = await callAsClub(
              alice,
              "com.atproto.space.getDelegationToken",
              { params: { space } }
            );
            const { credential, result } = await requestCredential(
              at(club.endpoint),
              space,
              {
                delegationToken: (token.said as { token?: string }).token ?? ""
              }
            );

            if (credential === undefined) {
              throw new Error(
                `The group got no credential for ${space}: ${String(token.status)} ${JSON.stringify(token.said)}, then ${String(result.status)} ${JSON.stringify(result.json)}`
              );
            }

            const listed = await credentialGet(
              at(club.endpoint),
              credential,
              "com.atproto.space.listWriters",
              { space }
            );
            const { repos = [] } = (listed.json ?? {}) as {
              repos?: { $type: string; repo: string }[];
            };

            expect({
              status: listed.status,
              said: listed.json
            }).toMatchObject({ status: 200 });

            return repos
              .filter(({ $type }) => $type.endsWith("#repoWrite"))
              .map(({ repo }) => repo)
              .toSorted();
          };

          /** A reader of `space` from a second client library, `@atcute/space-client`, which verifies every answer itself: its credential is in the name of whoever `delegate` asks a delegation token of. */
          const readerOf = (
            space: string,
            delegate: (space: string) => Promise<Answer>
          ): SpaceReader => {
            const didResolver = new CompositeDidDocumentResolver({
              methods: {
                plc: new PlcDidDocumentResolver({ fetch: sandboxFetch })
              }
            });

            return new SpaceReader({
              space: space as SpaceRef,
              didResolver,
              fetch: sandboxFetch,
              credentialResolver: new XrpcSpaceCredentialResolver({
                didResolver,
                fetch: sandboxFetch,
                async delegationTokenProvider(ref) {
                  const answer = await delegate(ref);
                  const { token } = (answer.said ?? {}) as { token?: string };

                  if (token === undefined) {
                    throw new Error(
                      `getDelegationToken: ${String(answer.status)} ${JSON.stringify(answer.said)}`
                    );
                  }

                  return token;
                }
              })
            });
          };

          beforeAll(async () => {
            terrarium = await createTerrarium({
              groupHost: groupHost(await freePorts())
            });
            await terrarium.createAccount({
              name: "lexicons",
              handle: "lexicons.example.dev"
            });
            await terrarium.publishLexicons("lexicons", LEXICONS);
            [alice, bob, carol, dave, erin, frank, gina] = (await Promise.all(
              ["alice", "bob", "carol", "dave", "erin", "frank", "gina"].map(
                async (name): Promise<Account> =>
                  terrarium.createAccount({ name })
              )
            )) as [
              Account,
              Account,
              Account,
              Account,
              Account,
              Account,
              Account
            ];
            club = await terrarium.createGroup({
              name: "club",
              founder: "alice",
              roles: [
                {
                  id: "keeper",
                  displayName: "Inbox keeper",
                  permissions: [
                    "space:*?manage=create",
                    `space:${INBOX}?action=read`
                  ],
                  canAssign: []
                }
              ],
              members: { bob: ["keeper"], carol: [], dave: [] }
            });

            for (const member of ["bob", "carol", "dave"]) {
              // oxlint-disable-next-line eslint/no-await-in-loop -- each writes their own side of their membership, as their app would.
              await terrarium.confirmMembership("club", member);
            }

            syncer = createSyncerInbox({
              endpoint: `https://${SYNCER}`,
              service: `did:web:${SYNCER}#syncer`
            });
            terrarium.mount(SYNCER, async (request) => syncer.handle(request));
            browser = await chromium.launch();
          }, 240_000);

          afterAll(async () => {
            await browser?.close();
            await terrarium?.dispose();
          }, PROCESS_HOOK_MS);

          // The way into the rest: a group keeps an inbox only if a member whose role makes spaces can make one under atproto's own policy, not the group's own.
          it("1. is made under the group's account by a member whose role makes spaces, with atproto's memberspace policy open to every writer", async () => {
            const made = await callAsClub(
              bob,
              "com.atproto.space.createSpace",
              {
                input: {
                  spaceType: INBOX,
                  skey: "inbox",
                  policy: memberspace(true)
                }
              }
            );

            expect(made).toMatchObject({
              status: 200,
              said: { space: `at:space/${club.did}/${INBOX}/inbox` }
            });
            inbox = (made.said as { space: string }).space;

            // Kept as asked: anyone may write, and only those it lists read.
            await expect(
              callAsClub(bob, "com.atproto.space.getSpace", {
                params: { space: inbox }
              })
            ).resolves.toMatchObject({
              status: 200,
              said: {
                policy: {
                  $type: "com.atproto.memberspace.policy",
                  publicWrite: true,
                  publicRead: false
                }
              }
            });
          }, 120_000);

          // What an inbox is for: someone outside the group writes in it from their own PDS, which tells the host, and the host takes it, so readers and syncers learn of it.
          it("2. takes a letter from an account outside the group, which its own PDS tells the host of", async () => {
            const space = madeInbox();
            const mark = terrarium.events.mark("erin writes").seq;
            const { written, letter: sent } = await writeLetter(erin, space);

            expect(written).toMatchObject({ status: 200 });
            letter = sent;
            await expect(told(mark, erin)).resolves.toEqual([200]);
            await expect(writersOf(space)).resolves.toContain(erin.did);
          }, 120_000);

          // Who reads is the point of an inbox: the group's people, and how. Under atproto's policy a member's roles count only for a session as the group, as far as their group-wide space permissions reach, and the policy's own member list for reading in one's own name.
          it("3. is read through the group by the members whose roles reach it, and in their own name only by those its member list names", async () => {
            const space = madeInbox();

            // Dave, a member and no more, is listed to read, by an admin.
            await expect(
              callAsClub(alice, "com.atproto.memberspace.putMembers", {
                input: {
                  space,
                  members: [{ did: dave.did, read: true, write: false }]
                }
              })
            ).resolves.toMatchObject({ status: 200 });

            const readings = {
              alice: {
                throughGroup: await readingOf(alice, "group"),
                ownName: await readingOf(alice, "self")
              },
              bob: {
                throughGroup: await readingOf(bob, "group"),
                ownName: await readingOf(bob, "self")
              },
              dave: {
                throughGroup: await readingOf(dave, "group"),
                ownName: await readingOf(dave, "self")
              }
            };

            expect(readings).toMatchObject({
              // An admin's roles reach every space; the keeper role reads inboxes across the group.
              alice: {
                throughGroup: { reads: true },
                ownName: { reads: false }
              },
              bob: { throughGroup: { reads: true }, ownName: { reads: false } },
              // A plain member's roles reach nothing, but the list names dave.
              dave: { throughGroup: { reads: false }, ownName: { reads: true } }
            });
          }, 240_000);

          // What the host and the PDSes hand one client they must hand any: the same reads through a second client library, `@atcute/space-client`, which checks every record against the writer's MAC and decides from each error what to do next.
          it("3b. gives another client library dave's own-name read of erin's letter, verified at her PDS, and the group's sync of the inbox's writers", async () => {
            const space = madeInbox();
            const own = readerOf(space, async (ref) =>
              callAsSelf(dave, "com.atproto.space.getDelegationToken", {
                params: { space: ref }
              })
            );
            const group = readerOf(space, async (ref) =>
              callAsClub(alice, "com.atproto.space.getDelegationToken", {
                params: { space: ref }
              })
            );

            await expect(
              own.getRecord(erin.did as Did, LETTER as Nsid, letter?.rkey ?? "")
            ).resolves.toMatchObject({ value: { text: letter?.text } });
            await expect(syncedBy(group)).resolves.toEqual({
              records: [`${erin.did} ${LETTER} ${letter?.text}`],
              result: expect.objectContaining({
                type: "completed",
                complete: true,
                failed: []
              })
            });
          }, 240_000);

          // A group's members space holds its roles and memberships in the group's repo at the host, and each member's confirmation in their own repo at their own PDS: an app showing who's in a group syncs it, as a member, across every one of those PDSes.
          it("3c. is one of a group's spaces another client library syncs, its members space read in a member's name across each member's PDS", async () => {
            const reader = readerOf(
              `at:space/${club.did}/org.atgrp.members/self`,
              async (ref) =>
                callAsSelf(dave, "com.atproto.space.getDelegationToken", {
                  params: { space: ref }
                })
            );
            const { records, result } = await syncedBy(reader);

            expect(result).toMatchObject({ type: "completed", failed: [] });
            expect(records).toEqual(
              expect.arrayContaining(
                [bob, carol, dave].map(
                  ({ did }) => `${did} org.atgrp.confirmation `
                )
              )
            );
            expect(records).toContain(`${club.did} org.atgrp.role `);
          }, 240_000);

          // An inbox open to every writer is still closed to every reader it doesn't name: a member whose roles don't reach it, an outsider, and the writer itself beyond its own repo.
          it("4. is kept from a member whose role doesn't reach it, from other outsiders, and from the writer beyond its own letter", async () => {
            const space = madeInbox();
            const readings = {
              carol: {
                throughGroup: await readingOf(carol, "group"),
                ownName: await readingOf(carol, "self")
              },
              frank: { ownName: await readingOf(frank, "self") },
              erin: { ownName: await readingOf(erin, "self") }
            };

            expect(readings).toMatchObject({
              carol: {
                throughGroup: { reads: false },
                ownName: { reads: false }
              },
              frank: { ownName: { reads: false } },
              erin: { ownName: { reads: false } }
            });

            // Her own letter is hers, at her own PDS.
            await expect(
              callAsSelf(erin, "com.atproto.space.getRecord", {
                params: {
                  space,
                  repo: erin.did,
                  collection: LETTER,
                  rkey: letter?.rkey ?? ""
                }
              })
            ).resolves.toMatchObject({
              status: 200,
              said: { value: { text: letter?.text } }
            });
          }, 240_000);

          // Someone writing what they shouldn't has to be kept out for good: removeWriter drops them only until their next write, as atproto has it, and the lasting way is the member list's write:false.
          it("5. keeps a writer out by its member-list entry, where removeWriter alone lets its next write back in", async () => {
            const space = madeInbox();

            await expect(
              callAsClub(alice, "com.atproto.space.removeWriter", {
                input: { space, repo: erin.did }
              })
            ).resolves.toMatchObject({ status: 200 });
            await expect(writersOf(space)).resolves.not.toContain(erin.did);

            const again = terrarium.events.mark("erin writes again").seq;

            expect((await writeLetter(erin, space)).written).toMatchObject({
              status: 200
            });
            await expect(told(again, erin)).resolves.toEqual([200]);
            await expect(writersOf(space)).resolves.toContain(erin.did);

            await expect(
              callAsClub(alice, "com.atproto.memberspace.putMembers", {
                input: {
                  space,
                  members: [{ did: erin.did, read: false, write: false }]
                }
              })
            ).resolves.toMatchObject({ status: 200 });
            await expect(writersOf(space)).resolves.not.toContain(erin.did);

            const blocked = terrarium.events.mark("erin writes, blocked").seq;
            const { written } = await writeLetter(erin, space);
            // Refused by her PDS, or by the host when her PDS tells it.
            const statuses =
              written.status === 200 ? await told(blocked, erin) : [];

            expect({ written, statuses }).toSatisfy(
              () =>
                written.status >= 400 ||
                (statuses.length > 0 &&
                  statuses.every((status) => status >= 400))
            );
            await expect(writersOf(space)).resolves.not.toContain(erin.did);
          }, 240_000);

          // The other way to run an inbox: closed to every writer but those it names, who may be outside the group.
          it("5b. takes letters only from the accounts outside the group that an allow list names, when it's closed to every other writer", async () => {
            const made = await callAsClub(
              alice,
              "com.atproto.space.createSpace",
              {
                input: {
                  spaceType: INBOX,
                  skey: "allowed",
                  policy: memberspace(false)
                }
              }
            );

            expect(made).toMatchObject({ status: 200 });

            const space = (made.said as { space: string }).space;

            await expect(
              callAsClub(alice, "com.atproto.memberspace.putMembers", {
                input: {
                  space,
                  members: [{ did: gina.did, read: false, write: true }]
                }
              })
            ).resolves.toMatchObject({ status: 200 });

            const mark = terrarium.events.mark("gina and frank write").seq;
            const fromGina = await writeLetter(gina, space);
            const fromFrank = await writeLetter(frank, space);

            expect(fromGina.written).toMatchObject({ status: 200 });
            await expect(told(mark, gina)).resolves.toEqual([200]);

            const refused =
              fromFrank.written.status === 200 ? await told(mark, frank) : [];

            expect({ written: fromFrank.written, refused }).toSatisfy(
              () =>
                fromFrank.written.status >= 400 ||
                (refused.length > 0 && refused.every((status) => status >= 400))
            );
            await expect(writersOf(space)).resolves.toEqual([gina.did]);
          }, 240_000);

          // An inbox is answered in the writer's own: the group writes in the outsider's own space, at their PDS, as the group, and the outsider reads it there, as atproto's own inboxes work. Needs nothing of the group's inbox.
          it("6. answers an outsider in the outsider's own inbox, at their PDS, where they read the group's letter", async () => {
            const made = await callAsSelf(
              erin,
              "com.atproto.space.createSpace",
              {
                input: {
                  spaceType: INBOX,
                  skey: "self",
                  policy: memberspace(true)
                }
              }
            );

            expect(made).toMatchObject({ status: 200 });

            const space = (made.said as { space: string }).space;
            const text = "from the club";
            const answer = await callAsClub(
              alice,
              "com.atproto.space.createRecord",
              {
                input: {
                  repo: club.did,
                  space,
                  collection: LETTER,
                  record: {
                    $type: LETTER,
                    text,
                    createdAt: new Date().toISOString()
                  }
                }
              }
            );

            expect(answer).toMatchObject({ status: 200 });

            const rkey =
              (answer.said as { uri?: string }).uri?.split("/").at(-1) ?? "";
            const token = await callAsSelf(
              erin,
              "com.atproto.space.getDelegationToken",
              { params: { space } }
            );
            const { credential, result } = await requestCredential(
              at(erin.endpoint),
              space,
              {
                delegationToken: (token.said as { token?: string }).token ?? ""
              }
            );

            expect({ status: result.status, said: result.json }).toMatchObject({
              status: 200
            });

            const read =
              credential &&
              (await credentialGet(
                at(club.endpoint),
                credential,
                "com.atproto.space.getRecord",
                { space, repo: club.did, collection: LETTER, rkey }
              ));

            expect({ status: read?.status, said: read?.json }).toMatchObject({
              status: 200,
              said: { value: { text } }
            });
          }, 120_000);

          // An app keeps up with an inbox through a syncer, as with any space: one registered for the inbox hears of each write the host takes.
          it("7. tells a syncer registered for the inbox of an outsider's letter", async () => {
            const space = madeInbox();
            const token = await callAsClub(
              alice,
              "com.atproto.space.getDelegationToken",
              { params: { space } }
            );
            const registered = await requestCredential(
              at(club.endpoint),
              space,
              {
                delegationToken: (token.said as { token?: string }).token ?? "",
                notify: {
                  endpoint: syncer.inbox.endpoint,
                  token: syncer.inbox.issueToken(space)
                }
              }
            );

            expect({
              status: registered.result.status,
              said: registered.result.json
            }).toMatchObject({ status: 200 });
            expect((await writeLetter(frank, space)).written).toMatchObject({
              status: 200
            });

            const heard = await syncer.inbox.waitFor(
              ({ lxm, body }) =>
                lxm === "com.atproto.space.notifySpaceUpdate" &&
                (body as { update?: { repo?: string } }).update?.repo ===
                  frank.did,
              15_000
            );

            expect(heard?.body).toMatchObject({
              space,
              update: {
                $type: "com.atproto.space.defs#repoWrite",
                repo: frank.did
              }
            });
          }, 120_000);
        }
      );

      describe("groups in a project's config, as the Vite plugin and the CLI make them", () => {
        let server: Server;

        beforeAll(async () => {
          server = await startServer({
            ...(await sandboxPorts()),
            groupHost: groupHost(await freePorts())
          });
        }, 180_000);

        afterAll(async () => {
          await server?.close();
        }, PROCESS_HOOK_MS);

        it("makes a config's groups once, with their members, and leaves them be when the dev server starts again", async () => {
          const accounts = { alice: {}, bob: {} };
          const groups = {
            club: {
              founder: "alice",
              joinPolicy: "approval" as const,
              members: { bob: ["member"] }
            }
          };

          await provision(server.url, accounts, groups);

          const [club] = await json<Group[]>(
            await fetch(`${server.url}/groups`)
          );

          // Again, as a restarted dev server does: the group is there, so it isn't made a second time, which the host would refuse.
          await provision(server.url, accounts, groups);

          await expect(
            json<Group[]>(await fetch(`${server.url}/groups`))
          ).resolves.toEqual([club]);
          expect(club).toMatchObject({
            name: "club",
            handle: "club.groups.test",
            founder: "alice"
          });
          // Where a test's own process, which nothing intercepts, reaches the group's host.
          expect(
            (await fetch(`${club?.local ?? ""}/xrpc/_health`)).status
          ).toBe(200);
          await expect(
            json<{ groupHost?: string; groups?: number }>(
              await fetch(`${server.url}/health`)
            )
          ).resolves.toMatchObject({
            groupHost: "https://groups.terrarium.test",
            groups: 1
          });
        }, 120_000);

        // The CLI and the MCP server invite and join through the control API, so an invite-only group can be joined from a shell or by an agent.
        it("invites an account to an invite-only group and lets it join with the invite, over the control API", async () => {
          await provision(
            server.url,
            { dave: {}, erin: {} },
            { crew: { founder: "dave", joinPolicy: "invite" } }
          );

          const post = async (path: string, body: unknown): Promise<Response> =>
            fetch(`${server.url}${path}`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body)
            });

          expect(
            (await post("/groups/crew/join", { account: "erin" })).ok
          ).toBe(false);

          const { invite } = await json<{ invite: string }>(
            await post("/groups/crew/invite", { account: "erin" })
          );

          await expect(
            json(await post("/groups/crew/join", { account: "erin", invite }))
          ).resolves.toEqual({ status: "admitted" });
        }, 120_000);

        // A demo business's menu is a config group's records: what the config says is what its public repo holds, each time the dev server starts.
        it("writes a config group's records every time it starts, given the group, so they can name it", async () => {
          const accounts = { carol: {} };

          await provision(server.url, accounts, groupsWith("Spring"));
          // Again, changed, as a restarted dev server does with an edited config.
          await provision(server.url, accounts, groupsWith("Summer"));

          const venue = server.terrarium.group("venue");
          const read = await server.terrarium.fetch(
            new Request(
              `${venue?.endpoint ?? ""}/xrpc/com.atproto.repo.getRecord?repo=${venue?.did ?? ""}&collection=com.example.menu&rkey=self`
            )
          );

          await expect(read.json()).resolves.toMatchObject({
            value: { name: "Summer", venue: venue?.did }
          });
        }, 120_000);
      });

      describe("a sandbox started again from its directory", () => {
        let dir: string;

        beforeAll(async () => {
          dir = await mkdtemp(join(tmpdir(), "terrarium-groups-restart-"));
        });

        afterAll(async () => {
          await rm(dir, { recursive: true, force: true, maxRetries: 5 });
        });

        it("keeps its groups, at the host, in the PLC directory and on Jetstream alike, so the next group and the next write still work", async () => {
          const port = await freePorts();
          const first = await createTerrarium({
            dir,
            groupHost: groupHost(port)
          });
          const club = await (async (): Promise<Group> => {
            try {
              await first.createAccount({ name: "alice" });
              await first.createAccount({ name: "bob" });

              return await first.createGroup({
                name: "club",
                founder: "alice",
                joinPolicy: "open"
              });
            } finally {
              await first.dispose();
            }
          })();
          const again = await createTerrarium({
            dir,
            groupHost: groupHost(port)
          });

          try {
            expect(again.groups()).toEqual([club]);

            const resolved = await again.fetch(
              new Request(`https://${club.handle}/.well-known/atproto-did`)
            );
            const document = await again.fetch(
              new Request(`${again.plcUrl}/${club.did}`)
            );

            await expect(resolved.text()).resolves.toBe(club.did);
            expect(document.status).toBe(200);

            // Its declaration is still on Jetstream for an app reading from before the restart, as an account's writes are: how an app finds the groups made before it first read.
            const socket = again.connect(
              `${again.jetstreamUrl}?wantedCollections=org.atgrp.declaration&cursor=0`
            );
            const declared: string[] = [];

            socket.onmessage = ({ data }) => {
              declared.push((JSON.parse(data) as { did: string }).did);
            };
            await expect.poll(() => declared).toContain(club.did);
            socket.close();
            // The host still holds the group, and still signs for it: someone joins, and a second group gets a DID of its own.
            await expect(again.joinGroup("club", "bob")).resolves.toBe(
              "admitted"
            );

            const second = await again.createGroup({
              name: "second",
              founder: "alice"
            });

            expect(second.did).not.toBe(club.did);
          } finally {
            await again.dispose();
          }
        }, 300_000);
      });

      // Moving a group from one host to another needs both in one sandbox, each holding its own groups: the move is tested in the host, and this is what it stands on.
      describe("two hosts in one sandbox", () => {
        let terrarium: Terrarium;
        let bob: Account;
        let club: Group;
        let crew: Group;

        beforeAll(async () => {
          terrarium = await createTerrarium({
            groupHost: [
              groupHost(await freePorts()),
              { ...groupHost(await freePorts()), name: "guilds" }
            ]
          });
          await terrarium.createAccount({ name: "alice" });
          bob = await terrarium.createAccount({ name: "bob" });
          club = await terrarium.createGroup({
            name: "club",
            founder: "alice",
            joinPolicy: "open"
          });
          crew = await terrarium.createGroup({
            name: "crew",
            founder: "alice",
            joinPolicy: "open",
            host: "guilds"
          });
        }, 240_000);

        afterAll(async () => {
          await terrarium?.dispose();
        }, PROCESS_HOOK_MS);

        // An app finds a group's host from its DID document, and its handle from that host: a group made on one but named for the other would be found nowhere.
        it("makes each group on the host it's asked for, under that host's domain, with a DID document naming that host", async () => {
          const found = await Promise.all(
            [club, crew].map(async ({ did, handle, endpoint }) => {
              const document = await json<{
                service: { id: string; serviceEndpoint: string }[];
              }>(
                await terrarium.fetch(new Request(`${terrarium.plcUrl}/${did}`))
              );
              const resolved = await terrarium.fetch(
                new Request(`https://${handle}/.well-known/atproto-did`)
              );

              return {
                handle,
                endpoint,
                pds: document.service.find(({ id }) => id === "#atproto_pds")
                  ?.serviceEndpoint,
                resolves: (await resolved.text()) === did
              };
            })
          );

          expect(found).toEqual([
            {
              handle: "club.groups.test",
              endpoint: "https://groups.terrarium.test",
              pds: "https://groups.terrarium.test",
              resolves: true
            },
            {
              handle: "crew.guilds.test",
              endpoint: "https://guilds.terrarium.test",
              pds: "https://guilds.terrarium.test",
              resolves: true
            }
          ]);
        });

        // Each host knows only its own groups, and takes service auth only for its own DID: a member of both is in one group on each.
        it("sends each group's joins to its own host, which lists only its own", async () => {
          await expect(terrarium.joinGroup("club", "bob")).resolves.toBe(
            "admitted"
          );
          await expect(terrarium.joinGroup("crew", "bob")).resolves.toBe(
            "admitted"
          );

          const listed = await Promise.all(
            [club, crew].map(async ({ endpoint }) => {
              const lxm = "org.atgrp.internal.getActorGroups";
              const token = await serviceAuth(
                {
                  fetch: async (request) => terrarium.fetch(request),
                  host: endpoint,
                  did: `did:web:${new URL(endpoint).host}`
                },
                bob,
                lxm
              );
              const { groups } = await json<{ groups: { did: string }[] }>(
                await terrarium.fetch(
                  new Request(`${endpoint}/xrpc/${lxm}?actor=${bob.did}`, {
                    headers: { authorization: `Bearer ${token}` }
                  })
                )
              );

              return groups.map(({ did }) => did);
            })
          );

          expect(listed).toEqual([[club.did], [crew.did]]);
        });

        it.runIf(CONSOLE !== undefined)(
          "signs an app in as a group on its own host's console",
          async () => {
            const APP = "guildapp.example.internal";
            let tokens: Tokens = {};
            const client = mountApp(
              terrarium,
              APP,
              "atproto",
              () => crew.handle,
              (said) => {
                tokens = said;
              }
            );
            const browser = await chromium.launch();

            try {
              const context = await browser.newContext();

              await route(context, terrarium);

              const page = await context.newPage();

              await page.goto(`https://${APP}/sign-in`);
              await signInAsGroup(page, bob, crew);
              await expect(page.locator("body").innerText()).resolves.toBe(
                `Signed in as ${crew.did}`
              );
              expect(tokens).toMatchObject({ sub: crew.did, member: bob.did });
              await expect(client.restore(crew.did)).resolves.toBeDefined();
            } finally {
              await browser.close();
            }
          },
          120_000
        );
      });
    }
  );
}

// A group may move between kinds of host, so a sandbox runs both kinds at once.
describe.skipIf(COMMAND === undefined || WORKER === undefined)(
  `a command's host and a Worker's in one sandbox${COMMAND && WORKER ? "" : " (skipped: set both TERRARIUM_GROUP_HOST and TERRARIUM_GROUP_WORKER)"}`,
  () => {
    let terrarium: Terrarium;

    beforeAll(async () => {
      terrarium = await createTerrarium({
        groupHost: [
          groupHostOf({
            kind: "command",
            host: COMMAND && { command: COMMAND },
            skipped: ""
          })(await freePorts()),
          {
            ...groupHostOf({
              kind: "worker",
              host: WORKER && { worker: WORKER },
              skipped: ""
            })(await freePorts()),
            name: "guilds"
          }
        ]
      });
      await terrarium.createAccount({ name: "alice" });
      await terrarium.createAccount({ name: "bob" });
    }, 240_000);

    afterAll(async () => {
      await terrarium?.dispose();
    }, PROCESS_HOOK_MS);

    it("makes a group on each, and lets a member into both", async () => {
      const groups = [
        await terrarium.createGroup({
          name: "club",
          founder: "alice",
          joinPolicy: "open"
        }),
        await terrarium.createGroup({
          name: "crew",
          founder: "alice",
          joinPolicy: "open",
          host: "guilds"
        })
      ];

      expect(groups.map(({ handle }) => handle)).toEqual([
        "club.groups.test",
        "crew.guilds.test"
      ]);
      await expect(terrarium.joinGroup("club", "bob")).resolves.toBe(
        "admitted"
      );
      await expect(terrarium.joinGroup("crew", "bob")).resolves.toBe(
        "admitted"
      );
    }, 120_000);
  }
);
