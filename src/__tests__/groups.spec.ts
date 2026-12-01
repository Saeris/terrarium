import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { serviceAuth } from "../groups";
import {
  createTerrarium,
  type Account,
  type Group,
  type GroupHostConfig,
  type Terrarium
} from "../terrarium";

/**
 * Atmosphere Groups: a group is an account of its own on a group host, which is its PDS, the authority for its spaces, and its OAuth server. An app built against the sandbox has to find a group as it would on the network (its handle, its DID document naming the host, its declaration), see people join it, and sign in as it. The host is Bluesky's reference one, a Rust server the caller builds (README, "Atmosphere Groups"), so these run only where its command is given:
 *
 *     TERRARIUM_GROUP_HOST='["wsl","-d","Ubuntu","-e","/home/me/group-host/target/release/terrarium-group-host"]'
 *     TERRARIUM_GROUP_CONSOLE='["node","C:/src/group-host/web/build"]'
 */

const parse = (name: string): readonly string[] | undefined => {
  const value = process.env[name];

  return value === undefined || value === ""
    ? undefined
    : (JSON.parse(value) as string[]);
};

const COMMAND = parse("TERRARIUM_GROUP_HOST");
const CONSOLE = parse("TERRARIUM_GROUP_CONSOLE");

/** Ports in WSL's range for the host, and in Terrarium's own for its console, which runs here. */
const groupHost = (port: number): GroupHostConfig => ({
  command: COMMAND ?? [],
  ...(CONSOLE && { console: CONSOLE, consolePort: port - 31_100 + 27_600 }),
  port
});

const json = async <T>(response: Response): Promise<T> => {
  if (!response.ok) {
    throw new Error(
      `${response.url}: ${String(response.status)} ${await response.text()}`
    );
  }

  return (await response.json()) as T;
};

describe.skipIf(COMMAND === undefined)(
  `Atmosphere Groups${COMMAND === undefined ? " (skipped: set TERRARIUM_GROUP_HOST to the command that starts a group host built as the README says)" : ""}`,
  () => {
    describe("a group, found as the network finds one", () => {
      let terrarium: Terrarium;
      let alice: Account;
      let club: Group;

      beforeAll(async () => {
        terrarium = await createTerrarium({ groupHost: groupHost(31_100) });
        alice = await terrarium.createAccount({ name: "alice" });
        club = await terrarium.createGroup({
          name: "club",
          founder: "alice",
          displayName: "The Club"
        });
      }, 180_000);

      afterAll(async () => {
        await terrarium?.dispose();
      });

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
          await terrarium.fetch(new Request(`${terrarium.plcUrl}/${club.did}`))
        );

        expect(document.alsoKnownAs).toContain(`at://${club.handle}`);
        expect(document.service).toContainEqual(
          expect.objectContaining({
            id: "#atproto_pds",
            serviceEndpoint: "https://groups.terrarium.test"
          })
        );
      });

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

      beforeAll(async () => {
        terrarium = await createTerrarium({ groupHost: groupHost(31_110) });
        await terrarium.createAccount({ name: "alice" });
        bob = await terrarium.createAccount({ name: "bob" });
        carol = await terrarium.createAccount({ name: "carol" });
      }, 180_000);

      afterAll(async () => {
        await terrarium?.dispose();
      });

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
        const listed = await asPerson<{
          members: { actor: { did: string }; roles: { role: string }[] }[];
        }>(bob, "org.atgrp.internal.listMembers", { group: crew.did });
        const rolesOf = (account: Account): string[] | undefined =>
          listed.members
            .find(({ actor }) => actor.did === account.did)
            ?.roles.map(({ role }) => role)
            .toSorted();

        expect(rolesOf(bob)).toEqual(["captain", "member"]);
        expect(rolesOf(carol)).toEqual(["member"]);
      });
    });

    describe("a sandbox started again from its directory", () => {
      let dir: string;

      beforeAll(async () => {
        dir = await mkdtemp(join(tmpdir(), "terrarium-groups-restart-"));
      });

      afterAll(async () => {
        await rm(dir, { recursive: true, force: true, maxRetries: 5 });
      });

      it("keeps its groups, at the host and in the PLC directory alike, so the next group and the next write still work", async () => {
        const first = await createTerrarium({
          dir,
          groupHost: groupHost(31_120)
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
          groupHost: groupHost(31_120)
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
  }
);
