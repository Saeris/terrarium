import { Resolver } from "node:dns/promises";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as CBOR from "@atcute/cbor";
import * as CID from "@atcute/cid";
import {
  deriveDidFromGenesisOp,
  signOperation,
  type Operation,
  type UnsignedOperation
} from "@atcute/did-plc";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { control } from "../control";
import { admit, requestJoin, type GroupHostClient } from "../groups";
import type { TerrariumEvent } from "../events";
import type { JetstreamEvent } from "../jetstream";
import { keyFrom, newKey } from "../keys";
import {
  createTerrarium,
  type Account,
  type Group,
  type GroupHostConfig,
  type Terrarium
} from "../terrarium";
import { PROCESS_HOOK_MS } from "./hooks";
import { sandboxPorts } from "./ports";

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
  /** A command's: the DNS servers it asks, `DNS_SERVERS`. */
  readonly dnsServers?: string;
}

const ask = async (terrarium: Terrarium, url: string): Promise<string> =>
  (await terrarium.fetch(new Request(url))).text();

/** The host that answers at a local address, as it names itself. */
const hostAt = async (local = ""): Promise<string> =>
  ((await (await fetch(local)).json()) as Given).publicUrl;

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
  }, PROCESS_HOOK_MS);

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
  }, PROCESS_HOOK_MS);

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
  }, PROCESS_HOOK_MS);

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
  }, PROCESS_HOOK_MS);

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

  // The reference host looks up who publishes an app's permission set or a space's type at the DNS servers it's given, over UDP: a host that's a command is given the sandbox's own, which answers as the network would, from the sandbox's records, Atmosphere Groups' among them.
  it("gives a host that's a command a DNS server of the sandbox's, which answers its _lexicon records", async () => {
    const { dnsServers = "" } = await given(
      "https://clubs.terrarium.test/xrpc/given"
    );
    const resolver = new Resolver({ timeout: 2000, tries: 1 });

    resolver.setServers([dnsServers]);
    await expect(resolver.resolveTxt("_lexicon.atgrp.org")).resolves.toEqual([
      [expect.stringMatching(/^did=did:plc:/u)]
    ]);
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

/**
 * A deployment's proxy sends a group host the reference host's paths (`/xrpc/`, `/oauth/`, `/.well-known/`, `/img/`) and its console everything else at the host's address. A host with routes of its own beyond those has its deployment's proxy send them to it too, and says which in `paths`: sent to the console instead, an app could neither use such a route nor learn that a host lacks it, since the host's own 404 never arrived either. Two hosts, a Worker and a command, each with a console and a list of its own.
 */
describe("a group host's own paths, beside its console", () => {
  const groupHost: GroupHostConfig[] = [
    { worker, console: PROCESS, paths: ["/experimental/"] },
    { name: "guilds", command: PROCESS, console: PROCESS, paths: ["/admin"] }
  ];
  let terrarium: Terrarium;

  /** What a request at `url` gets: the host's own answer, or a redirect to the console. */
  const asked = async (
    url: string
  ): Promise<{ status: number; location: string | null; body: string }> => {
    const response = await terrarium.fetch(new Request(url));

    return {
      status: response.status,
      location: response.headers.get("location"),
      body: await response.text()
    };
  };

  beforeAll(async () => {
    terrarium = await createTerrarium({ groupHost });
  }, 120_000);

  afterAll(async () => {
    await terrarium?.dispose();
  }, PROCESS_HOOK_MS);

  it("sends a path under one of its prefixes to the host, which answers it, or says it has no such route", async () => {
    await expect(
      asked(
        "https://groups.terrarium.test/experimental/inboxes?group=did:example:club"
      )
    ).resolves.toEqual({
      status: 200,
      location: null,
      body: JSON.stringify({ inboxes: "did:example:club" })
    });
    await expect(
      asked("https://groups.terrarium.test/experimental/outboxes")
    ).resolves.toEqual({ status: 404, location: null, body: "Not found" });
  });

  // A prefix given without its last slash is the same prefix: a host that's a command is sent it as a Worker is.
  it("does the same for a host that's a command", async () => {
    const { status, body } = await asked(
      "https://guilds.terrarium.test/admin/stats"
    );

    expect(status).toBe(200);
    expect(JSON.parse(body)).toMatchObject({
      host: "guilds.terrarium.test",
      publicUrl: "https://guilds.terrarium.test"
    });
  });

  // The console's pages, which apps link to at the host's address, are still the console's.
  it("still sends any other path at the host's address to its console", async () => {
    await expect(asked("https://groups.terrarium.test/new")).resolves.toEqual({
      status: 307,
      location: "https://groups.internal/new",
      body: ""
    });
  });

  // A prefix is whole path segments, as the reference host's are: `/experimentally` is a console page a deployment's proxy wouldn't send the host.
  it("sends a path that only starts with the same letters to the console", async () => {
    await expect(
      asked("https://groups.terrarium.test/experimentally")
    ).resolves.toMatchObject({
      status: 307,
      location: "https://groups.internal/experimentally"
    });
    await expect(
      asked("https://guilds.terrarium.test/administrator")
    ).resolves.toMatchObject({
      status: 307,
      location: "https://guilds.internal/administrator"
    });
  });

  // Each host is its own deployment: one's routes aren't another's.
  it("keeps each host's list its own", async () => {
    await expect(
      asked("https://groups.terrarium.test/admin/stats")
    ).resolves.toMatchObject({
      status: 307,
      location: "https://groups.internal/admin/stats"
    });
    await expect(
      asked("https://guilds.terrarium.test/experimental/inboxes")
    ).resolves.toMatchObject({
      status: 307,
      location: "https://guilds.internal/experimental/inboxes"
    });
  });

  // A prefix that isn't a path would never match, silently; `/` would send the host every one of its console's pages.
  it.each([
    { path: "experimental/", why: "isn't an absolute path" },
    {
      path: "https://groups.terrarium.test/experimental/",
      why: "isn't an absolute path"
    },
    { path: "/", why: "would send the host every page of its console" }
  ])("won't start with $path, which $why", async ({ path, why }) => {
    await expect(
      createTerrarium({ groupHost: { worker, paths: [path] } })
    ).rejects.toThrow(
      `A group host's \`paths\` can't include ${path}: it ${why}`
    );
  });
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

/**
 * A group moved from one host to another by the standard migration flow: the host it joins makes it, deactivated, a PLC operation names that host as its PDS and the handle there, then the new host activates it and the old host deactivates it. Each host's firehose says so, in an order no one controls. A relay takes an account's events only from the host its DID document names, so a reader of Jetstream hears the new host's word last, as on the network; taking every host's, it would hear the old host switch the group off after the move. And everything else that finds the group finds it by its DID document, so it follows the move. The group's DID and its operations are the test's, signed with its own rotation key; the two hosts stand in for real ones (`fixtures/group-host`, with its `Firehose`).
 */
describe("a group moving between two hosts", () => {
  const LOCAL = /^http:\/\/127\.0\.0\.1:\d+$/u;

  const hosting = {
    ...worker,
    durableObjects: { COUNT: "Count", FIREHOSE: "Firehose" }
  };
  let terrarium: Terrarium;
  let rotationKey: string;
  let genesis: Identity;
  let did: string;
  let made: Group;
  /** What Jetstream carried about the group, in order. */
  const carried: JetstreamEvent[] = [];
  let waiting: { count: number; resolve: () => void } | undefined;

  /** Once Jetstream has carried `count` of the group's events. */
  const carriedUntil = async (count: number): Promise<void> =>
    new Promise((resolve) => {
      if (carried.length >= count) {
        resolve();
      } else {
        waiting = { count, resolve };
      }
    });

  let seq = 0;

  /** Have a host send a frame on its firehose, as it would: `#identity` with a handle, or `#account`. */
  const emit = async (
    host: string,
    type: "#identity" | "#account",
    body: Readonly<Record<string, unknown>>
  ): Promise<void> => {
    seq += 1;

    const frame = new Uint8Array([
      ...CBOR.encode({ op: 1, t: type }),
      ...CBOR.encode({ did, seq, time: new Date().toISOString(), ...body })
    ]);
    const sent = await terrarium.fetch(
      new Request(`https://${host}.terrarium.test/xrpc/emit`, {
        method: "POST",
        body: frame
      })
    );

    await expect(sent.text()).resolves.toBe("1");
  };

  interface Identity {
    readonly did: string;
    readonly op: Operation;
  }

  /** Submit an operation to the sandbox's directory, signed with `key`, naming `handle` and `host`: a new DID's first, or one following `prev`. */
  const operate = async (
    key: string,
    handle: string,
    host: string,
    prev?: Identity
  ): Promise<Identity> => {
    const unsigned: UnsignedOperation = {
      type: "plc_operation",
      prev: prev
        ? CID.toString(await CID.create(CID.CODEC_DCBOR, CBOR.encode(prev.op)))
        : null,
      alsoKnownAs: [`at://${handle}`],
      rotationKeys: [await (await keyFrom(key)).exportPublicKey("did")],
      verificationMethods: {
        atproto: await (await keyFrom(key)).exportPublicKey("did")
      },
      services: {
        atproto_pds: {
          type: "AtprotoPersonalDataServer",
          endpoint: `https://${host}.terrarium.test`
        }
      }
    };
    const op = await signOperation(unsigned, await keyFrom(key));
    const of = prev?.did ?? (await deriveDidFromGenesisOp(op));
    const accepted = await terrarium.fetch(
      new Request(`https://plc.directory/${of}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(op)
      })
    );

    expect(accepted.status).toBe(200);

    return { did: of, op };
  };

  /** Have a host hold a group at a handle, as it does once it has made it, or let go of the handle (no DID). */
  const hold = async (
    host: string,
    handle: string,
    held?: string
  ): Promise<void> => {
    await terrarium.fetch(
      new Request(`https://${host}.terrarium.test/xrpc/hold`, {
        method: "POST",
        body: JSON.stringify({ handle, did: held })
      })
    );
  };

  /** A handle's `_atproto` TXT record over DNS-over-HTTPS, as a resolver asks for it: the DID it names, if any. */
  const txt = async (handle: string): Promise<string | null> => {
    const answer = (await (
      await terrarium.fetch(
        new Request(
          `https://cloudflare-dns.com/dns-query?name=_atproto.${handle}&type=TXT`,
          { headers: { accept: "application/dns-json" } }
        )
      )
    ).json()) as { Answer?: { data: string }[] };

    return answer.Answer?.[0]?.data.replaceAll(/^"did=|"$/gu, "") ?? null;
  };

  /** A blob through the image CDN, which the fixture answers with the host it came from. */
  const picture = async (of: string): Promise<string> =>
    ask(
      terrarium,
      `https://cdn.bsky.app/img/avatar/plain/${of}/bafkreiblob@jpeg`
    );

  beforeAll(async () => {
    terrarium = await createTerrarium({
      ports: (await sandboxPorts()).ports,
      listen: true,
      groupHost: [{ worker: hosting }, { name: "guilds", worker: hosting }]
    });
    await terrarium.createAccount({ name: "alice" });
    await terrarium.createAccount({ name: "bob" });
    rotationKey = await newKey();
    genesis = await operate(rotationKey, "club.groups.test", "groups");
    ({ did } = genesis);
    await hold("groups", "club.groups.test", did);
    made = await terrarium.createGroup({ name: "club", founder: "alice" });
    terrarium.jetstream.subscribe(
      { wantedDids: [did], wantedCollections: [] },
      (event) => {
        carried.push(event);

        if (waiting && carried.length >= waiting.count) {
          waiting.resolve();
        }
      }
    );
  }, 120_000);

  afterAll(async () => {
    await terrarium?.dispose();
  }, PROCESS_HOOK_MS);

  it("carries the group's events from the host its DID document names, and never the old host's after the move", async () => {
    // Made on its first host.
    await emit("groups", "#account", { active: true });
    await carriedUntil(1);

    // The host it moves to makes it, deactivated, before the directory names that host.
    await hold("guilds", "club.guilds.test", did);
    await emit("guilds", "#account", { active: false, status: "deactivated" });
    await emit("guilds", "#identity", { handle: "club.guilds.test" });
    await carriedUntil(2);

    await operate(rotationKey, "club.guilds.test", "guilds", genesis);

    // The new host activates it, then the old host deactivates it and lets its handle go.
    await emit("guilds", "#identity", { handle: "club.guilds.test" });
    await emit("guilds", "#account", { active: true });
    await carriedUntil(4);
    await emit("groups", "#account", { active: false, status: "deactivated" });
    await emit("groups", "#identity", { handle: "club.groups.test" });
    await carriedUntil(5);
    await hold("groups", "club.groups.test");

    expect(
      carried.map((event) =>
        event.kind === "account"
          ? { account: event.account.active }
          : event.kind === "identity"
            ? { identity: event.identity.handle ?? null }
            : event.kind
      )
    ).toEqual([
      { account: true },
      // Any host's `#identity` is passed on, as a relay passes it on, but a handle only from the host that speaks for the group.
      { identity: null },
      { identity: "club.guilds.test" },
      { account: true },
      { identity: null }
    ]);

    // Why the two `#account` events weren't carried is in the event log.
    const rejected = (
      await terrarium.events.list({ kinds: ["firehose"], limit: 10_000 })
    ).flatMap((event) =>
      event.kind === "firehose" && event.data.jetstream === "rejected"
        ? [{ from: event.from, reason: event.data.reason }]
        : []
    );

    expect(rejected).toEqual([
      {
        from: "host:guilds",
        reason: `${did}'s DID document names groups.terrarium.test, not guilds.terrarium.test`
      },
      {
        from: "host:groups",
        reason: `${did}'s DID document names guilds.terrarium.test, not groups.terrarium.test`
      }
    ]);
  }, 120_000);

  // After the move above. Terrarium made the group on its first host, but where it is now and what it's called are its DID document's to say: going by where it was made, a member would ask to join at a host that no longer holds it.
  it("finds the group where its DID document says it is: its endpoint and handle, joining and admitting, its pictures and its handle", async () => {
    const bob = terrarium.account("bob");
    /** Bob's roles in the group on a host, as that host holds them. */
    const rolesOn = async (host: string): Promise<unknown> =>
      JSON.parse(
        await ask(
          terrarium,
          `https://${host}.terrarium.test/roles?${new URLSearchParams({ group: did, member: bob?.did ?? "" }).toString()}`
        )
      );
    const moved = {
      name: "club",
      did,
      handle: "club.guilds.test",
      endpoint: "https://guilds.terrarium.test",
      local: expect.stringMatching(LOCAL),
      founder: "alice"
    };

    expect(made).toEqual({
      ...moved,
      handle: "club.groups.test",
      endpoint: "https://groups.terrarium.test"
    });
    expect(terrarium.group("club")).toEqual(moved);
    expect(terrarium.groups()).toEqual([moved]);

    // A client nothing intercepts, such as a test's own process, reaches each host at the group's `local`, which follows it too: worked out from where the group was made, it would be the host that no longer holds it.
    await expect(hostAt(made.local)).resolves.toBe(
      "https://groups.terrarium.test"
    );
    await expect(hostAt(terrarium.group("club")?.local)).resolves.toBe(
      "https://guilds.terrarium.test"
    );

    await expect(terrarium.joinGroup("club", "bob")).resolves.toBe("pending");
    await terrarium.admit("club", "bob", ["poster"]);
    await expect(rolesOn("guilds")).resolves.toEqual(["member", "poster"]);
    await expect(rolesOn("groups")).resolves.toBeNull();

    await expect(picture(did)).resolves.toBe(
      "https://guilds.terrarium.test bafkreiblob"
    );

    // A group's handle is its host's to vouch for: the new host's for the new handle, and the old one's no longer, as it let go of it.
    await expect(txt("club.guilds.test")).resolves.toBe(did);
    await expect(txt("club.groups.test")).resolves.toBeNull();
    await expect(
      ask(
        terrarium,
        "https://slingshot.microcosm.blue/xrpc/com.bad-example.identity.resolveMiniDoc?identifier=club.guilds.test"
      ).then((text) => JSON.parse(text) as unknown)
    ).resolves.toMatchObject({
      did,
      handle: "club.guilds.test",
      pds: "https://guilds.terrarium.test"
    });
  }, 120_000);

  // A group host listens at 127.0.0.1 alone, so its local address means something only on the sandbox's machine: given to another laptop, it would name whatever listens there on that one.
  it("gives a group's local address over the control API to a caller on this machine, and not to one on the LAN", async () => {
    const asked = async (host: string, path: string): Promise<unknown> =>
      (
        await control(terrarium)(
          new Request(`http://${host}${path}`, { headers: { host } })
        )
      ).json();
    const club = terrarium.group("club");
    const { local, ...elsewhere } = club ?? {};

    expect(local).toMatch(LOCAL);
    await expect(asked("127.0.0.1:2580", "/groups/club")).resolves.toEqual(
      club
    );
    await expect(asked("localhost:2580", "/groups")).resolves.toEqual([club]);
    await expect(asked("192.168.1.20:2580", "/groups/club")).resolves.toEqual(
      elsewhere
    );
  });

  // An app can make a group by calling a host itself, as a member's app does: Terrarium never hears of it, but its handle and pictures are found as any other group's are, from its host and its DID document.
  it("finds a group made on a host directly, which Terrarium never recorded", async () => {
    const direct = await operate(
      await newKey(),
      "direct.guilds.test",
      "guilds"
    );

    await hold("guilds", "direct.guilds.test", direct.did);

    expect(
      terrarium.owns(
        "https://cloudflare-dns.com/dns-query?name=_atproto.direct.guilds.test&type=TXT"
      )
    ).toBe(true);
    await expect(txt("direct.guilds.test")).resolves.toBe(direct.did);
    await expect(picture(direct.did)).resolves.toBe(
      "https://guilds.terrarium.test bafkreiblob"
    );
    // Its name, founder and membership helpers are Terrarium's own record, which only `createGroup` writes.
    expect(terrarium.groups().map(({ did: each }) => each)).toEqual([did]);
  }, 120_000);
});
