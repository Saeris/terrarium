import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as v from "valibot";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { provision } from "../config";
import type { CirrusOptions } from "../engines/cirrus";
import { startServer, type Server } from "../server";
import type { Account, Terrarium } from "../terrarium";
import { PROCESS_HOOK_MS } from "./hooks";
import { sandboxPorts, type SandboxPorts } from "./ports";

/**
 * A sandbox starts its PDSes and group hosts together where nothing needs one before another. What it starts must still be what starting them one at a time made: each PDS on the port the configuration's order gives it, the accounts listed in that order, and each DID on its own PDS, whichever happens to be ready first. A later run, a restart from the state directory and a client outside the process all find them by those. And a component that can't start must say which it is, and take the others down with it.
 *
 * The order components become ready in is the test's, not the machine's: each start here, once it has started for real, waits at a gate until the test lets it through.
 */

const { gates, through } = vi.hoisted(() => {
  /** Components whose start the test holds, by name: each says when its start began and when it has started, and is ready, or fails, only once the test says, then says it has passed. */
  const held = new Map<
    string,
    {
      began: PromiseWithResolvers<void>;
      started: PromiseWithResolvers<void>;
      go: PromiseWithResolvers<void>;
      passed: PromiseWithResolvers<void>;
    }
  >();

  return {
    gates: held,
    /** Start a component for real and, if the test holds it, keep it at its gate once started. */
    through: async <T extends { dispose(): Promise<void> }>(
      component: string,
      start: () => Promise<T>
    ): Promise<T> => {
      const at = held.get(component);

      at?.began.resolve();

      const engine = await start();

      if (at !== undefined) {
        at.started.resolve();

        try {
          await at.go.promise;
        } catch (error) {
          await engine.dispose();
          throw error;
        }

        at.passed.resolve();
      }

      return engine;
    }
  };
});

vi.mock(import("../engines/cirrus"), async (original) => {
  const real = await original();

  return {
    ...real,
    startCirrus: async (options: CirrusOptions) =>
      through(`pds:${options.account.hostname.split(".")[0] ?? ""}`, async () =>
        real.startCirrus(options)
      )
  };
});

vi.mock(import("../engines/reference"), async (original) => {
  const real = await original();

  return {
    ...real,
    startReference: async (
      ...options: Parameters<typeof real.startReference>
    ) =>
      through(
        `pds:${options[0].names?.host.split(".")[0] ?? "reference"}`,
        async () => real.startReference(...options)
      )
  };
});

vi.mock(import("../engines/group-host"), async (original) => {
  const real = await original();

  return {
    ...real,
    startGroupHost: async (
      ...options: Parameters<typeof real.startGroupHost>
    ) =>
      through(`host:${options[1].name ?? ""}`, async () =>
        real.startGroupHost(...options)
      )
  };
});

/** Let everything held through, and hold nothing more. */
const openGates = (): void => {
  for (const { go } of gates.values()) {
    go.resolve();
  }

  gates.clear();
};

/** Hold each of these components at a gate once it has started. */
const hold = (...components: readonly string[]): void => {
  openGates();

  for (const component of components) {
    gates.set(component, {
      began: Promise.withResolvers(),
      started: Promise.withResolvers(),
      go: Promise.withResolvers(),
      passed: Promise.withResolvers()
    });
  }
};

/** How long to wait for every held component's start to begin before saying one didn't: only how long a failing test takes to say so, since a start begins at once unless it waits for another. */
const BEGIN_MS = 30_000;

/** Until every held component's start has begun: all of them starting at once, none waiting for another to be ready. Not until each has finished starting, which on a busy machine can take the reference PDS over a minute. */
const allBegan = async (): Promise<void> => {
  const waiting = new Set(gates.keys());
  let timer: NodeJS.Timeout | undefined;

  await Promise.race([
    Promise.all(
      [...gates].map(async ([component, { began }]) => {
        await began.promise;
        waiting.delete(component);
      })
    ),
    new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new Error(
            `${[...waiting].join(", ")} never began to start: each waited for another to be ready first.`
          )
        );
      }, BEGIN_MS);
    })
  ]).finally(() => {
    clearTimeout(timer);
  });
};

/** Let the held components be ready one at a time, in this order: each once it has started and passed its gate, then a task later, so the sandbox has heard it's ready before the next is let through. */
const release = async (order: readonly string[]): Promise<void> => {
  for (const component of order) {
    const at = gates.get(component);

    at?.go.resolve();
    // oxlint-disable-next-line eslint/no-await-in-loop -- each is ready before the next is let through.
    await at?.passed.promise;
    // oxlint-disable-next-line eslint/no-await-in-loop -- likewise.
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  }
};
/** How long a test that starts the reference PDS may take: its first start took up to 80 s on a saturated machine (README), and these start it twice. */
const REFERENCE_MS = 180_000;

/** The order components said they were ready in, since a mark. */
const readyOrder = async (
  terrarium: Terrarium,
  since: number
): Promise<string[]> =>
  (await terrarium.events.list({ since, kinds: ["lifecycle"], limit: 1000 }))
    .filter(
      (event) => event.kind === "lifecycle" && event.data.state === "ready"
    )
    .map(({ from }) => from ?? "");

const documentSchema = v.object({
  alsoKnownAs: v.array(v.string()),
  service: v.array(v.object({ serviceEndpoint: v.string() }))
});

const repoSchema = v.object({ did: v.string(), handle: v.string() });

/** Each account is on its own PDS at its own local port, and its DID document names it there: nothing crossed over between accounts that started together. */
const expectEachOnItsOwn = async (
  terrarium: Terrarium,
  accounts: readonly Account[]
): Promise<void> => {
  const found = await Promise.all(
    accounts.map(async ({ did, local }) => {
      const document = v.parse(
        documentSchema,
        await (
          await terrarium.fetch(new Request(`${terrarium.plcUrl}/${did}`))
        ).json()
      );
      const repo = await fetch(
        `${local ?? ""}/xrpc/com.atproto.repo.describeRepo?repo=${did}`
      );

      return {
        alsoKnownAs: document.alsoKnownAs,
        endpoint: document.service[0]?.serviceEndpoint,
        repo: repo.ok ? v.parse(repoSchema, await repo.json()) : repo.status
      };
    })
  );

  expect(found).toEqual(
    accounts.map(({ did, handle, endpoint }) => ({
      alsoKnownAs: [`at://${handle}`],
      endpoint,
      repo: { did, handle }
    }))
  );
};

/** Whether nothing listens on a port at 127.0.0.1. */
const isFree = async (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const probe = createServer();

    probe.once("error", () => {
      resolve(false);
    });
    probe.listen(port, "127.0.0.1", () => {
      probe.close(() => {
        resolve(true);
      });
    });
  });

const PROFILE = {
  collection: "app.bsky.actor.profile",
  rkey: "self",
  record: { displayName: "Alice" }
};

describe("a sandbox whose PDSes start together", () => {
  let dir: string;
  let ports: SandboxPorts;
  let server: Server | undefined;

  const local = (offset: number): string =>
    `http://127.0.0.1:${String(ports.ports.pds + offset)}`;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "terrarium-start-"));
    ports = await sandboxPorts();
  });

  afterAll(async () => {
    openGates();
    await server?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }, PROCESS_HOOK_MS);

  // A port is how a client outside the process finds an account's PDS, and the state file keeps it: given by whichever started first, it would change from one run to the next, and so would the order `accounts()` lists them in.
  it(
    "gives each account the port its place in the configuration gives it, and lists them in that order, whichever is ready first",
    async () => {
      server = await startServer({ dir, ...ports });

      const { seq } = server.terrarium.events.mark("made");

      hold("pds:reference", "pds:alice", "pds:bob");

      const provisioning = provision(server.url, {
        rae: { engine: "reference" },
        alice: { records: [PROFILE] },
        bob: {}
      });

      await allBegan();
      await release(["pds:bob", "pds:alice", "pds:reference"]);
      await provisioning;

      await expect(readyOrder(server.terrarium, seq)).resolves.toEqual([
        "pds:bob",
        "pds:alice",
        "pds:reference"
      ]);
      expect(
        server.terrarium.accounts().map(({ name, local: at }) => [name, at])
      ).toEqual([
        ["rae", local(0)],
        ["alice", local(1)],
        ["bob", local(2)]
      ]);
      await expectEachOnItsOwn(server.terrarium, server.terrarium.accounts());
    },
    REFERENCE_MS
  );

  // A sandbox's directory is its accounts: started again, all together, it has to be the same accounts at the same ports with the same records, or a test's fixtures and a client's saved session point at nothing.
  it(
    "comes back from its state directory with everything it had, whichever PDS is ready first",
    async () => {
      const before = server?.terrarium.accounts();

      await server?.close();
      server = undefined;
      hold("pds:reference", "pds:alice", "pds:bob");

      const starting = startServer({ dir, ...ports });

      await allBegan();
      await release(["pds:alice", "pds:bob", "pds:reference"]);
      server = await starting;

      const alice = server.terrarium.account("alice");
      const profile = await fetch(
        `${alice?.local ?? ""}/xrpc/com.atproto.repo.getRecord?repo=${alice?.did ?? ""}&collection=${PROFILE.collection}&rkey=self`
      );

      expect(server.terrarium.accounts()).toEqual(before);
      await expectEachOnItsOwn(server.terrarium, server.terrarium.accounts());
      await expect(profile.json()).resolves.toMatchObject({
        value: PROFILE.record
      });
    },
    REFERENCE_MS
  );
});

describe("a sandbox with several reference PDSes", () => {
  let dir: string;
  let ports: SandboxPorts;
  let server: Server | undefined;

  const local = (offset: number): string =>
    `http://127.0.0.1:${String(ports.ports.pds + offset)}`;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "terrarium-start-references-"));
    ports = await sandboxPorts();
  });

  afterAll(async () => {
    openGates();
    await server?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }, PROCESS_HOOK_MS);

  // Each reference PDS is a Node process loading thousands of modules, seconds each: a config's two starting one after the other would double what a dev server waits. And as with accounts, each takes the port the config's order gives it, whichever is ready first, before the accounts after them.
  it(
    "starts a config's reference PDSes at once, each on the port its place in the config gives it, before its accounts",
    async () => {
      server = await startServer({ dir, ...ports });

      const { seq } = server.terrarium.events.mark("made");

      hold("pds:east", "pds:west");

      const provisioning = provision(
        server.url,
        { alice: {}, eve: { pds: "east" } },
        {},
        ["east", "west"]
      );

      await allBegan();
      await release(["pds:west", "pds:east"]);
      await provisioning;

      await expect(readyOrder(server.terrarium, seq)).resolves.toEqual(
        expect.arrayContaining(["pds:west", "pds:east"])
      );
      expect(
        server.terrarium
          .referencePdses()
          .map(({ name, local: at }) => [name, at])
      ).toEqual([
        ["east", local(0)],
        ["west", local(1)]
      ]);
      expect(
        server.terrarium.accounts().map(({ name, local: at }) => [name, at])
      ).toEqual([
        ["alice", local(2)],
        ["eve", local(0)]
      ]);
      await expectEachOnItsOwn(server.terrarium, server.terrarium.accounts());
    },
    REFERENCE_MS
  );

  // Started again, every reference PDS starts with the rest, an empty one too, none waiting for another to be ready.
  it(
    "starts every reference PDS beside the accounts when it starts again from its directory",
    async () => {
      const before = {
        pdses: server?.terrarium.referencePdses(),
        accounts: server?.terrarium.accounts()
      };

      await server?.close();
      server = undefined;
      hold("pds:east", "pds:west", "pds:alice");

      const starting = startServer({ dir, ...ports });

      await allBegan();
      await release(["pds:alice", "pds:west", "pds:east"]);
      server = await starting;

      expect(server.terrarium.referencePdses()).toEqual(before.pdses);
      expect(server.terrarium.accounts()).toEqual(before.accounts);
      await expectEachOnItsOwn(server.terrarium, server.terrarium.accounts());
    },
    REFERENCE_MS
  );
});

const worker = {
  script: fileURLToPath(
    new URL("./fixtures/group-host/index.js", import.meta.url)
  ),
  compatibilityDate: "2026-09-01",
  durableObjects: { COUNT: "Count" },
  r2Buckets: ["FILES"],
  secrets: ["KEY"]
};

describe("a sandbox whose group hosts start together", () => {
  let server: Server | undefined;

  afterAll(async () => {
    openGates();
    await server?.close();
  }, PROCESS_HOOK_MS);

  // The first host given is where a group goes when it names none, and the one `groupHost` names: if it were whichever was ready first, a test's groups would land on one host one run and another the next.
  it("keeps them in the order they were given, whichever is ready first", async () => {
    hold("host:groups", "host:guilds");

    const starting = startServer({
      ...(await sandboxPorts()),
      groupHost: [{ worker }, { name: "guilds", worker }]
    });

    await allBegan();
    await release(["host:guilds", "host:groups"]);
    server = await starting;

    const hosts = (await readyOrder(server.terrarium, 0)).filter((component) =>
      component.startsWith("host:")
    );

    expect(hosts).toEqual(["host:guilds", "host:groups"]);
    expect(server.terrarium.groupHost).toBe("https://groups.terrarium.test");
  }, 120_000);
});

describe("accounts made at once on Cirrus, in a sandbox listening on its ports", () => {
  let ports: SandboxPorts;
  let server: Server | undefined;

  afterAll(async () => {
    await server?.close();
  }, PROCESS_HOOK_MS);

  // Each must be given a port of its own: given the same next free port, the second PDS couldn't listen on it, and the state file would hold one port for two accounts. In the order they were asked for, as one after another would have them.
  it("gives each a port of its own, in the order they were asked for", async () => {
    openGates();
    ports = await sandboxPorts();
    server = await startServer(ports);

    const { terrarium } = server;
    const made = await Promise.all(
      ["alice", "bob", "carol"].map(async (name) =>
        terrarium.createAccount({ name })
      )
    );

    expect(made.map(({ local }) => local)).toEqual(
      [0, 1, 2].map(
        (offset) => `http://127.0.0.1:${String(ports.ports.pds + offset)}`
      )
    );
    expect(terrarium.accounts().map(({ name }) => name)).toEqual([
      "alice",
      "bob",
      "carol"
    ]);
    await expectEachOnItsOwn(terrarium, made);
  }, 120_000);
});

const lifecycleSchema = v.object({
  kind: v.string(),
  from: v.optional(v.string()),
  failed: v.optional(v.boolean()),
  data: v.object({ state: v.optional(v.string()) })
});

/** What the event log file says of the last start: each component's lifecycle, in order. */
const lastStart = async (dir: string): Promise<[string, string, boolean][]> => {
  const events = (await readFile(join(dir, "events.jsonl"), "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => v.parse(lifecycleSchema, JSON.parse(line)))
    .filter(({ kind }) => kind === "lifecycle");
  const from = events.findLastIndex(
    ({ from: component, data }) =>
      component === "terrarium" && data.state === "starting"
  );

  return events
    .slice(from)
    .map(({ from: component, data, failed }) => [
      component ?? "",
      data.state ?? "",
      failed === true
    ]);
};

const missingWorker = {
  script: fileURLToPath(
    new URL("./fixtures/group-host/missing.js", import.meta.url)
  ),
  compatibilityDate: "2026-09-01"
};

describe("a sandbox with a component that can't start", () => {
  let dir: string;
  let ports: SandboxPorts;
  let state: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "terrarium-start-fails-"));
    ports = await sandboxPorts();
    gates.clear();

    const server = await startServer({ dir, ...ports });

    for (const name of ["alice", "bob"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- made one at a time, as a sandbox made before this one was.
      await server.terrarium.createAccount({ name });
    }

    await server.close();
    state = await readFile(join(dir, "terrarium.json"), "utf8");
  }, 120_000);

  afterAll(async () => {
    openGates();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }, PROCESS_HOOK_MS);

  // Started together, the one that failed isn't simply the last one to have said it was starting: the error has to name it. The others started beside it, already listening or not yet, must stop, or they hold their ports against the next start, and the state file must be as it was.
  it.each([
    {
      failing: "pds:bob",
      groupHost: undefined,
      fail: async (): Promise<void> => {
        await allBegan();
        await release(["pds:alice"]);
        // Once it's running, so there's a workerd to stop.
        await gates.get("pds:bob")?.started.promise;
        gates.get("pds:bob")?.go.reject(new Error("bob's workerd fell over"));
      }
    },
    {
      failing: "host:groups",
      groupHost: { worker: missingWorker },
      fail: async (): Promise<void> => {
        await allBegan();
        await release(["pds:alice", "pds:bob"]);
      }
    }
  ])(
    "fails naming $failing, and leaves nothing running",
    async ({ failing, groupHost, fail }) => {
      hold("pds:alice", "pds:bob");

      // Caught as it happens, which may be before the test has let everything through.
      const failed = (async (): Promise<unknown> => {
        try {
          await startServer({ dir, ...ports, groupHost });

          return undefined;
        } catch (error) {
          return error;
        }
      })();

      await fail();
      await expect(failed).resolves.toMatchObject({
        message: expect.stringContaining(`Terrarium couldn't start ${failing}`)
      });

      const told = await lastStart(dir);
      const ready = told.filter(([, said]) => said === "ready");

      // Each ready one stopped, the failing one said it failed, and the sandbox stopped last.
      expect(ready.length).toBeGreaterThan(0);

      for (const [component] of ready) {
        expect(told).toContainEqual([component, "stopped", false]);
      }

      expect(
        told.filter(([, , failure]) => failure).map(([component]) => component)
      ).toEqual([failing]);
      expect(told.at(-1)).toEqual(["terrarium", "stopped", false]);
      await expect(
        Promise.all(
          [0, 1, 2].map(async (offset) => isFree(ports.ports.pds + offset))
        )
      ).resolves.toEqual([true, true, true]);

      if (groupHost === undefined) {
        await expect(
          readFile(join(dir, "terrarium.json"), "utf8")
        ).resolves.toBe(state);
      }
    },
    120_000
  );
});
