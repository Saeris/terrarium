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
import { MemoryStore, OAuthClient } from "@atcute/oauth-node-client";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { provision } from "../config";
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
                permissions: [
                  { type: "permission", resource: "repo", collection: [POST] }
                ]
              }
            }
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
            await terrarium.publishLexicons("lexicons", [authPost]);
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
          await expect(
            json<{ groupHost?: string; groups?: number }>(
              await fetch(`${server.url}/health`)
            )
          ).resolves.toMatchObject({
            groupHost: "https://groups.terrarium.test",
            groups: 1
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
