import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import {
  createTerrarium,
  type GroupHostConfig,
  type Terrarium
} from "../terrarium";

/**
 * A group host that's a Worker, as Terrarium runs one: from its bundle and bindings, under Miniflare. A Worker standing in for a real host (`fixtures/group-host`) says what it was given, so what Terrarium promises any Worker host is held here, where CI runs, and not only where a real one is built (`groups.spec.ts`, with `TERRARIUM_GROUP_WORKER`).
 */

const worker = {
  script: fileURLToPath(
    new URL("./fixtures/group-host/index.js", import.meta.url)
  ),
  compatibilityDate: "2026-09-01",
  durableObjects: { COUNT: "Count" },
  r2Buckets: ["FILES"],
  secrets: ["KEY"]
};

interface Given {
  readonly host: string;
  readonly publicUrl: string;
  readonly handleDomain: string;
  readonly consoleUrl: string;
  readonly key: string;
}

const ask = async (terrarium: Terrarium, url: string): Promise<string> =>
  (await terrarium.fetch(new Request(url))).text();

describe("a group host that's a Worker", () => {
  let dir: string;
  let terrarium: Terrarium;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "terrarium-worker-host-"));
    terrarium = await createTerrarium({ dir, groupHost: { worker } });
  }, 120_000);

  afterAll(async () => {
    await terrarium?.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  // A host learns where it is, and where its groups' handles and its console are, from the reference host's settings: a Worker has no other way to.
  it("is given the reference host's settings, and its secrets as private keys", async () => {
    const given = JSON.parse(
      await ask(terrarium, "https://groups.terrarium.test/")
    ) as Given;

    expect(given).toEqual({
      host: "groups.terrarium.test",
      publicUrl: "https://groups.terrarium.test",
      handleDomain: ".groups.test",
      consoleUrl: "https://groups.internal",
      key: expect.stringMatching(/^[\da-f]{64}$/u)
    });
    expect(terrarium.groupHost).toBe("https://groups.terrarium.test");
  });

  // A group's handle is answered by its host at the handle's own address, for every group it makes, which the sandbox can't know in advance.
  it("answers at every name under the groups' handle domain, as the host it was asked at", async () => {
    const given = JSON.parse(
      await ask(terrarium, "https://any-group.groups.test/")
    ) as Given;

    expect(given.host).toBe("any-group.groups.test");
  });

  it("has its R2 buckets", async () => {
    await expect(
      ask(terrarium, "https://groups.terrarium.test/blob")
    ).resolves.toBe("a file");
  });

  // Its requests reach the sandbox and nothing else, as the reference host's do through its proxy.
  it("is refused anything outside the sandbox", async () => {
    await expect(
      ask(terrarium, "https://groups.terrarium.test/outside")
    ).resolves.toBe("502");
  });

  // A host signs its groups' PLC operations and its own DID document with its keys: new ones after a restart would leave it unable to update the groups it made, which the PLC directory still holds.
  it("keeps its secrets and its Durable Objects' storage across a restart from the state directory", async () => {
    const { key } = JSON.parse(
      await ask(terrarium, "https://groups.terrarium.test/")
    ) as Given;

    await expect(
      ask(terrarium, "https://groups.terrarium.test/count")
    ).resolves.toBe("1");
    await terrarium.dispose();
    terrarium = await createTerrarium({ dir, groupHost: { worker } });

    const again = JSON.parse(
      await ask(terrarium, "https://groups.terrarium.test/")
    ) as Given;

    expect(again.key).toBe(key);
    await expect(
      ask(terrarium, "https://groups.terrarium.test/count")
    ).resolves.toBe("2");
  }, 120_000);
});

/** A process standing where a group host that's a command would, or its console, saying what it was given (`fixtures/group-host/process.js`). */
const PROCESS = [
  process.execPath,
  fileURLToPath(new URL("./fixtures/group-host/process.js", import.meta.url))
];

/** What a console standing in for the reference's says: where it was asked, and the host it was given. */
interface ConsoleGiven {
  readonly host: string;
  readonly groupHost: string;
}

/**
 * Moving a group from one host to another needs both at once in one sandbox, each a host in its own right, sharing the sandbox's PLC directory, PDSes and Jetstream: a group's DID document names its host by the address that host is told, and a member's PDS signs service auth for it by its DID, so two hosts told the same would be one host twice. Two Workers and a process, since a move may be between kinds.
 */
describe("several group hosts in one sandbox", () => {
  const HOSTS = ["groups", "guilds", "clubs"] as const;
  const groupHost: GroupHostConfig[] = [
    { worker, console: PROCESS },
    { name: "guilds", worker, console: PROCESS },
    { name: "clubs", command: PROCESS }
  ];
  let dir: string;
  let terrarium: Terrarium;

  const given = async (url: string): Promise<Given> =>
    JSON.parse(await ask(terrarium, url)) as Given;

  /** The two Workers' keys. */
  const keys = async (): Promise<string[]> =>
    Promise.all(
      ["groups", "guilds"].map(
        async (name) =>
          (await given(`https://${name}.terrarium.test/xrpc/given`)).key
      )
    );

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "terrarium-group-hosts-"));
    terrarium = await createTerrarium({ dir, groupHost });
  }, 120_000);

  afterAll(async () => {
    await terrarium?.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("tells each host its own address, handle domain and console, by its name", async () => {
    const told = await Promise.all(
      HOSTS.map(async (name) =>
        given(`https://${name}.terrarium.test/xrpc/given`)
      )
    );

    expect(told).toEqual(
      HOSTS.map((name) =>
        expect.objectContaining({
          host: `${name}.terrarium.test`,
          publicUrl: `https://${name}.terrarium.test`,
          handleDomain: `.${name}.test`,
          consoleUrl: `https://${name}.internal`
        })
      )
    );
    // Its keys are its identity: the PLC operations it signs for its groups, and its own.
    expect(told[0]?.key).not.toBe(told[1]?.key);
    // A sandbox with one host still names it here.
    expect(terrarium.groupHost).toBe("https://groups.terrarium.test");
  });

  // A group's handle is answered by the host that made it: answered by another, it would resolve to nothing, or to a DID that host doesn't hold.
  it("sends a handle under each host's domain to that host", async () => {
    const told = await Promise.all(
      HOSTS.map(async (name) => given(`https://club.${name}.test/`))
    );

    expect(told).toEqual(
      HOSTS.map((name) =>
        expect.objectContaining({
          host: `club.${name}.test`,
          publicUrl: `https://${name}.terrarium.test`
        })
      )
    );
  });

  // A group that moves keeps its DID, which the host it leaves and the host it joins both read and update: in two directories, each would hold a different history.
  it("gives each host the sandbox's one PLC directory", async () => {
    const alice = await terrarium.createAccount({ name: "alice" });
    const documents = await Promise.all(
      ["groups", "guilds"].map(async (name) =>
        ask(terrarium, `https://${name}.terrarium.test/xrpc/plc/${alice.did}`)
      )
    );

    expect(JSON.parse(documents[0] ?? "")).toMatchObject({ id: alice.did });
    expect(documents[1]).toBe(documents[0]);
  });

  // A member approves an app as a group on the console of the host that holds it, and that console has to reach that host: another host's console would show other groups.
  it("puts each host's console at its own .internal name, reaching its own host, and sends console pages at a host's address there", async () => {
    const NAMES = ["groups", "guilds"];
    const found = await Promise.all(
      NAMES.map(async (name) => {
        const said = JSON.parse(
          await ask(terrarium, `https://${name}.internal/`)
        ) as ConsoleGiven;
        // Where it reaches its host, which says who it is.
        const host = (await (
          await fetch(`${said.groupHost}/xrpc/given`)
        ).json()) as Given;
        const page = await terrarium.fetch(
          new Request(`https://${name}.terrarium.test/new`)
        );

        return {
          console: said.host,
          host: host.publicUrl,
          page: page.headers.get("location")
        };
      })
    );

    expect(found).toEqual(
      NAMES.map((name) => ({
        console: `${name}.internal`,
        host: `https://${name}.terrarium.test`,
        page: `https://${name}.internal/new`
      }))
    );
  });

  // An account's PDS is at `<name>.terrarium.test`, as a host is: whichever came second would answer for the other, silently.
  it("refuses an account named as a host, and two hosts with one name", async () => {
    await expect(terrarium.createAccount({ name: "guilds" })).rejects.toThrow(
      "guilds is a group host's name"
    );
    await expect(
      createTerrarium({ groupHost: [{ worker }, { worker }] })
    ).rejects.toThrow("There's already a host at groups.terrarium.test");
  }, 120_000);

  // Each keeps its keys and storage in a folder of its own: in one, they'd share an identity, or swap them, after a restart.
  it("keeps each host's identity and storage apart across a restart from the state directory", async () => {
    const before = await keys();

    await expect(
      ask(terrarium, "https://groups.terrarium.test/xrpc/count")
    ).resolves.toBe("1");
    await terrarium.dispose();
    terrarium = await createTerrarium({ dir, groupHost });

    await expect(keys()).resolves.toEqual(before);
    await expect(
      ask(terrarium, "https://groups.terrarium.test/xrpc/count")
    ).resolves.toBe("2");
    await expect(
      ask(terrarium, "https://guilds.terrarium.test/xrpc/count")
    ).resolves.toBe("1");
  }, 120_000);
});
