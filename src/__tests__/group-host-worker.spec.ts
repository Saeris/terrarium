import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { admit, requestJoin, type GroupHostClient } from "../groups";
import type { TerrariumEvent } from "../events";
import {
  createTerrarium,
  type Account,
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

/**
 * A host's own settings, such as who may found groups or who runs it, are its deployment's to give, and what it does under them is what a test of it checks. Where it is and what it reaches stay Terrarium's: changed, it would name itself and its groups where the sandbox doesn't send anyone.
 */
describe("a group host that's a Worker, given variables of its own", () => {
  let terrarium: Terrarium;

  const variable = async (name: string): Promise<unknown> =>
    JSON.parse(
      await ask(terrarium, `https://groups.terrarium.test/var?name=${name}`)
    );

  afterAll(async () => {
    await terrarium?.dispose();
  });

  it("has them, over the sandbox's choices for it", async () => {
    terrarium = await createTerrarium({
      groupHost: {
        worker: {
          ...worker,
          vars: { GROUP_FOUNDERS: "did:plc:founder", OPERATORS: "did:plc:op" }
        }
      }
    });

    await expect(variable("GROUP_FOUNDERS")).resolves.toBe("did:plc:founder");
    await expect(variable("OPERATORS")).resolves.toBe("did:plc:op");
    // Terrarium's other settings are still there.
    await expect(variable("PUBLIC_URL")).resolves.toBe(
      "https://groups.terrarium.test"
    );
  }, 120_000);

  it.each([
    { name: "PUBLIC_URL", what: "where Terrarium puts it" },
    { name: "PLC_URL", what: "the PLC directory it reaches" },
    { name: "KEY", what: "one of its secrets" }
  ])("won't start with one naming $what", async ({ name }) => {
    await expect(
      createTerrarium({
        groupHost: {
          worker: { ...worker, vars: { [name]: "https://elsewhere.example" } }
        }
      })
    ).rejects.toThrow(`A Worker group host's \`vars\` can't set ${name}`);
  });
});

/**
 * `admit` approves someone waiting by making their membership, and changes a member's roles by updating it, and the host refuses whichever is wrong. In an open group, asking to join is being let in, so a member given roles as a group is made is a member already. Atmosphere Groups names no error for a membership made over one that's there: Bluesky's reference host answers its own `JoinRequestNotFound`, and another host the error any repo gives. Telling the two apart by a refusal works on one host alone.
 */
describe("admitting someone on a group host", () => {
  let terrarium: Terrarium;
  let client: GroupHostClient;
  let alice: Account;
  let bob: Account;

  /** Bob's roles in `group`, as the host holds them. */
  const rolesOf = async (group: string): Promise<unknown> =>
    JSON.parse(
      await ask(
        terrarium,
        `https://groups.terrarium.test/roles?${new URLSearchParams({ group, member: bob.did }).toString()}`
      )
    );

  beforeAll(async () => {
    terrarium = await createTerrarium({ groupHost: { worker } });
    client = {
      fetch: async (request) => terrarium.fetch(request),
      host: "https://groups.terrarium.test",
      did: "did:web:groups.terrarium.test"
    };
    alice = await terrarium.createAccount({ name: "alice" });
    bob = await terrarium.createAccount({ name: "bob" });
  }, 120_000);

  afterAll(async () => {
    await terrarium?.dispose();
  });

  it.each([
    { refusing: "as Bluesky's reference host does", host: "reference" },
    { refusing: "as any repo does", host: "generic" }
  ])(
    "gives roles to a member and to someone waiting, on a host refusing $refusing",
    async ({ host }) => {
      // The fixture's groups are made up from their DIDs: `open` in one lets anyone in, `-reference` at its end refuses as the reference host does.
      const open = `did:example:open-${host}`;
      const approval = `did:example:approval-${host}`;

      await expect(requestJoin(client, bob, open)).resolves.toBe("admitted");
      await expect(requestJoin(client, bob, approval)).resolves.toBe("pending");

      await admit(client, alice, open, bob.did, ["poster"]);
      await admit(client, alice, approval, bob.did, ["poster"]);

      await expect(rolesOf(open)).resolves.toEqual(["member", "poster"]);
      await expect(rolesOf(approval)).resolves.toEqual(["member", "poster"]);
    }
  );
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

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
};

/** Whether anything takes a connection on `port` at `127.0.0.1`. */
const answers = async (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });

    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      resolve(false);
    });
  });

/**
 * A sandbox stops in a test's `afterAll`, which Vitest gives ten seconds. A process is asked to stop by closing its input, which the reference host, through `terrarium-group-host`, stops on; the reference console, SvelteKit's Node server, never reads its input, and waiting five seconds for it to hear its input close put every sandbox with a console half way to that limit, and past it on a busy machine. Three hosts in one sandbox, each a process standing in for one kind: one that stops when its input closes, with a console that doesn't; one that doesn't; and one that ignores a signal too, where a signal can be ignored.
 */
describe("stopping a sandbox's processes", () => {
  const groupHost: GroupHostConfig[] = [
    { command: PROCESS, console: [...PROCESS, "--ignore-input"] },
    { name: "guilds", command: [...PROCESS, "--ignore-input"] },
    {
      name: "clubs",
      command: [...PROCESS, "--ignore-input", "--ignore-signals"]
    }
  ];
  let dir: string;
  /** Each process's id and the port it answered on, by its component. */
  const running = new Map<string, { pid: number; port: number }>();
  let events: TerrariumEvent[];

  /** When `from` was last `state`, in the sandbox's clock. */
  const when = (from: string, state: string): number => {
    const found = events.findLast(
      (event) =>
        event.kind === "lifecycle" &&
        event.from === from &&
        event.data.state === state
    );

    if (!found) {
      throw new Error(`${from} was never ${state}.`);
    }

    return found.time;
  };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "terrarium-stopping-"));

    const terrarium = await createTerrarium({ dir, groupHost });
    const ready = await terrarium.events.list({
      kinds: ["lifecycle"],
      limit: 1000
    });

    for (const [component, url] of [
      ["host:groups", "https://groups.terrarium.test/xrpc/given"],
      ["console:groups", "https://groups.internal/"],
      ["host:guilds", "https://guilds.terrarium.test/xrpc/given"],
      ["host:clubs", "https://clubs.terrarium.test/xrpc/given"]
    ] as const) {
      const at = ready.find(
        (event) =>
          event.kind === "lifecycle" &&
          event.from === component &&
          event.data.state === "ready"
      );
      // oxlint-disable-next-line eslint/no-await-in-loop -- four processes, asked one after another.
      const { pid } = JSON.parse(await ask(terrarium, url)) as { pid: number };

      running.set(component, {
        pid,
        port: Number(
          new URL(at?.kind === "lifecycle" ? (at.data.url ?? "") : "").port
        )
      });
    }

    await terrarium.dispose();
    events = await terrarium.events.list({ kinds: ["lifecycle"], limit: 1000 });
  }, 120_000);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  // Signalled as its input closes, it's gone in tens of milliseconds, a few hundred on a busy machine: a second is well clear of that, and well short of the five seconds it was given to hear its input close.
  it("signals a console as it's stopped, since it never reads its input", () => {
    expect(
      when("console:groups", "stopped") - when("console:groups", "stopping")
    ).toBeLessThan(1000);
  });

  // The reference host writes its database and blobs as it stops: signalled first, it might not have.
  it("lets a host that stops when its input closes stop on its own", () => {
    expect(existsSync(join(dir, "groups", "stopped"))).toBe(true);
  });

  // One that doesn't hear its input close is signalled after a second's grace, which the reference host's 0.1 to 0.3 seconds through WSL is well inside: half a second more covers its proxy closing and its data going on a busy machine, and fails at the five seconds it once waited.
  it("signals a host that doesn't stop when its input closes, after a second", () => {
    expect(
      when("host:guilds", "stopped") - when("terrarium", "stopping")
    ).toBeLessThan(2500);
  });

  // A process left running holds its port and its data directory, and a sandbox started again from the state directory finds them taken.
  it("leaves nothing running, and every port free, even of a process that ignores a signal", async () => {
    const left = await Promise.all(
      [...running].map(async ([component, { pid, port }]) => ({
        component,
        running: isRunning(pid),
        answering: await answers(port)
      }))
    );

    expect(left).toEqual(
      [...running.keys()].map((component) => ({
        component,
        running: false,
        answering: false
      }))
    );
  });
});
