import type { ChildProcess } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as v from "valibot";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { REFERENCE_HOST } from "../engines/reference-names";
import { createTerrarium, type Account, type Terrarium } from "../terrarium";
import { sandboxPorts } from "./ports";
import { PROCESS_HOOK_MS } from "./hooks";

/**
 * The reference PDS is what bsky.social runs, so an account on it behaves exactly as one there would, and two implementations of spaces can be tested against each other. It has to be a real member of the sandbox: its accounts resolve like any other, are seeded the same way, reach Jetstream, and it reaches everything else in the sandbox at the network's addresses, as it would on the network.
 */

const NOTE = "dev.terrarium.test.note";
const BUILT = existsSync(
  fileURLToPath(new URL("../../dist/reference-child.mjs", import.meta.url))
);

const documentSchema = v.object({
  alsoKnownAs: v.array(v.string()),
  verificationMethod: v.array(v.object({ id: v.string() })),
  service: v.array(v.object({ serviceEndpoint: v.string() }))
});

describe("an account on the reference PDS", () => {
  let terrarium: Terrarium;
  let alice: Account;
  let bob: Account;

  const get = async (url: string): Promise<Response> =>
    terrarium.fetch(new Request(url));

  beforeAll(async () => {
    if (!BUILT) {
      throw new Error(
        "dist/reference-child.mjs is missing: build with `vp pack` before testing the reference PDS."
      );
    }

    terrarium = await createTerrarium();
    alice = await terrarium.createAccount({ name: "alice" });
    bob = await terrarium.createAccount({ name: "bob", engine: "reference" });
  }, 120_000);

  afterAll(async () => {
    await terrarium.dispose();
  }, PROCESS_HOOK_MS);

  it("is a did:plc on the reference PDS's host, which it shares, as bsky.social's accounts share theirs", async () => {
    const carol = await terrarium.createAccount({
      name: "carol",
      engine: "reference"
    });
    const document = v.parse(
      documentSchema,
      await (await get(`${terrarium.plcUrl}/${bob.did}`)).json()
    );

    expect(bob).toMatchObject({
      engine: "reference",
      handle: "bob.reference.test",
      endpoint: `https://${REFERENCE_HOST}`
    });
    expect(carol.endpoint).toBe(bob.endpoint);
    expect(document.alsoKnownAs).toEqual(["at://bob.reference.test"]);
    expect(document.service[0]?.serviceEndpoint).toBe(bob.endpoint);
    // The reference PDS makes its accounts' #atproto_kem keys itself, for spaces.
    expect(document.verificationMethod.map(({ id }) => id)).toContain(
      `${bob.did}#atproto_kem`
    );
  });

  it("is seeded like any other account, and read back by anyone", async () => {
    await terrarium.seed("bob", [
      {
        collection: NOTE,
        rkey: "hello",
        record: { text: "from the reference PDS" }
      }
    ]);

    const read = await get(
      `${bob.endpoint}/xrpc/com.atproto.repo.getRecord?repo=${bob.did}&collection=${NOTE}&rkey=hello`
    );

    expect(read.status).toBe(200);
    await expect(read.json()).resolves.toMatchObject({
      value: { text: "from the reference PDS" }
    });
  });

  it("reaches Jetstream, as its relay would carry it", async () => {
    const heard = new Promise<string>((resolve) => {
      const stop = terrarium.jetstream.subscribe(
        { wantedDids: [bob.did], wantedCollections: [NOTE] },
        (event) => {
          if (event.kind === "commit" && event.commit.rkey === "jetstream") {
            stop();
            resolve(event.commit.rkey);
          }
        }
      );
    });

    await terrarium.seed("bob", [
      { collection: NOTE, rkey: "jetstream", record: { text: "heard" } }
    ]);
    await expect(heard).resolves.toBe("jetstream");
  }, 30_000);

  it("finds a Cirrus account in the sandbox at the network's addresses, as it would on the network", async () => {
    const resolved = await get(
      `${bob.endpoint}/xrpc/com.atproto.identity.resolveHandle?handle=${alice.handle}`
    );

    expect(resolved.status).toBe(200);
    await expect(resolved.json()).resolves.toEqual({ did: alice.did });
  });

  // A browser asks for compression, and so does Node's `fetch` on its way to the control API: every consumer of the sandbox's `fetch` reads a body as it is, as a `fetch` of its own would give it, so one still compressed is unreadable, or read twice over.
  it("answers a request that accepts compression with a body that can be read as it is", async () => {
    const metadata = await terrarium.fetch(
      new Request(`${bob.endpoint}/.well-known/oauth-authorization-server`, {
        headers: { "accept-encoding": "gzip, deflate, br, zstd" }
      })
    );

    expect(metadata.headers.get("content-encoding")).toBeNull();
    await expect(metadata.json()).resolves.toMatchObject({
      issuer: bob.endpoint
    });
  });

  // An app calls a service, such as a group host, through its user's PDS (`atproto-proxy`), and the PDS sends on only the headers the app's request had: one it names but the app didn't send isn't sent at all. A service that refuses a `content-encoding` it can't read, as Bluesky's reference group host does, refused every call from this PDS when the sandbox sent such a header as the string "undefined".
  it("proxies an app's call to a service with the headers the app sent, and none it didn't", async () => {
    const SERVICE = "service.example.internal";
    let heard: Record<string, string> = {};

    terrarium.mount(SERVICE, async (request) => {
      if (new URL(request.url).pathname === "/.well-known/did.json") {
        return Response.json({
          "@context": ["https://www.w3.org/ns/did/v1"],
          id: `did:web:${SERVICE}`,
          service: [
            {
              id: "#example",
              type: "ExampleService",
              serviceEndpoint: `https://${SERVICE}`
            }
          ]
        });
      }

      heard = Object.fromEntries(request.headers);

      return Response.json({});
    });

    const { accessJwt } = v.parse(
      v.object({ accessJwt: v.string() }),
      await (
        await terrarium.fetch(
          new Request(`${bob.endpoint}/xrpc/com.atproto.server.createSession`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              identifier: bob.did,
              password: bob.password
            })
          })
        )
      ).json()
    );
    const called = await terrarium.fetch(
      new Request(`${bob.endpoint}/xrpc/com.example.ping`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${accessJwt}`,
          "atproto-proxy": `did:web:${SERVICE}#example`
        },
        body: JSON.stringify({})
      })
    );

    expect(called.status).toBe(200);
    expect(heard).toMatchObject({ "content-type": "application/json" });
    expect(heard).not.toHaveProperty("content-encoding");
    expect(Object.values(heard)).not.toContain("undefined");
  });

  it("won't take a handle it can't vouch for itself", async () => {
    await expect(
      terrarium.createAccount({
        name: "site",
        handle: "example.com",
        engine: "reference"
      })
    ).rejects.toThrow(/under \.reference\.test/u);
  });

  // It asks DNS for a handle's `_atproto` record before it tries HTTPS, and takes DNS's answer. Unless the sandbox answers that lookup, bsky.app, which has a real record of its own, resolves to Bluesky's account rather than the sandbox's, and example.com, which it won't fetch over HTTPS, doesn't resolve at all.
  it("finds a Cirrus account at a real domain as the sandbox's, by DNS, even where the domain has an _atproto record of its own", async () => {
    const site = await terrarium.createAccount({
      name: "site",
      handle: "example.com"
    });
    const app = await terrarium.createAccount({
      name: "app",
      handle: "bsky.app"
    });

    await Promise.all(
      [site, app].map(async (account) => {
        const resolved = await get(
          `${bob.endpoint}/xrpc/com.atproto.identity.resolveHandle?handle=${account.handle}`
        );

        await expect(resolved.json()).resolves.toEqual({ did: account.did });
      })
    );
  }, 60_000);
});

// A sandbox on this machine's loopback, as `terrarium start` runs by default, is nobody else's: its accounts' passwords are "password", and the reference PDS takes them like any other.
describe("the reference PDS's own port", () => {
  let terrarium: Terrarium;
  let carol: Account;
  /** The first of the sandbox's PDS ports. */
  let pds: number;

  beforeAll(async () => {
    const { ports } = await sandboxPorts();

    ({ pds } = ports);
    terrarium = await createTerrarium({ listen: true, ports });
    carol = await terrarium.createAccount({
      name: "carol",
      engine: "reference"
    });
  }, 120_000);

  afterAll(async () => {
    await terrarium.dispose();
  }, PROCESS_HOOK_MS);

  it("is on the sandbox's host, and no other address this machine has", async () => {
    const { port } = new URL(carol.local ?? "");
    const elsewhere = [
      "[::1]",
      ...Object.values(networkInterfaces())
        .flat()
        .filter((address) => address?.family === "IPv4" && !address.internal)
        .map((address) => address?.address ?? "")
    ];

    expect(new URL(carol.local ?? "").hostname).toBe("127.0.0.1");
    expect((await fetch(`${carol.local ?? ""}/xrpc/_health`)).status).toBe(200);

    const reached = await Promise.all(
      elsewhere.map(async (address) =>
        fetch(`http://${address}:${port}/xrpc/_health`).then(
          () => address,
          () => undefined
        )
      )
    );

    expect(reached.filter((address) => address !== undefined)).toEqual([]);
  }, 60_000);

  // Someone keeping the sandbox to ports they chose, for a firewall or to keep clear of other work on the machine, has to find every PDS there.
  it("is among the PDS ports the sandbox was given, and a Cirrus account made after it takes the next", async () => {
    const dave = await terrarium.createAccount({ name: "dave" });

    expect([carol.local, dave.local]).toEqual([
      `http://127.0.0.1:${String(pds)}`,
      `http://127.0.0.1:${String(pds + 1)}`
    ]);
  }, 60_000);
});

// The reference PDS is a process of its own, which can stop while the sandbox runs: it crashes, something kills it, or a Ctrl+C reaches it as well as the program holding the sandbox. That program has to go on, to stop everything else in its own order or to keep using its Cirrus accounts, and be told what it's lost.
describe("a sandbox whose reference PDS stops", () => {
  const spawned: ChildProcess[] = [];
  const record = (message: unknown): void => {
    spawned.push((message as { process: ChildProcess }).process);
  };
  const unhandled: unknown[] = [];
  const recordUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };

  beforeAll(() => {
    subscribe("child_process", record);
    process.on("unhandledRejection", recordUnhandled);
  });

  afterAll(() => {
    unsubscribe("child_process", record);
    process.off("unhandledRejection", recordUnhandled);
    vi.restoreAllMocks();
  });

  it("keeps the process holding it running, and says on stderr that the reference PDS is gone", async () => {
    const said = vi.spyOn(console, "error").mockReturnValue(undefined);
    await using terrarium = await createTerrarium();

    await terrarium.createAccount({ name: "bob", engine: "reference" });

    const pds = spawned.find(({ spawnargs }) =>
      spawnargs.some((arg) => arg.includes("reference-child"))
    );

    if (pds === undefined) {
      throw new Error("The reference PDS's process wasn't seen starting.");
    }

    pds.kill();
    await once(pds, "exit");
    await vi.waitFor(
      () => {
        expect(unhandled).toEqual([]);
        expect(said).toHaveBeenCalledWith(
          expect.stringContaining("pds:reference stopped on its own")
        );
      },
      { timeout: 5000 }
    );
    // The rest of the sandbox still answers.
    expect(
      (await terrarium.fetch(new Request(`${terrarium.plcUrl}/_health`))).status
    ).toBe(200);
  }, 60_000);
});

// A port found free before the PDS is started has to stay free for as long as it loads, over a minute on a busy runner, while other test files' sandboxes look for ports too, and Terrarium in one can't know what another has been given. Nothing outside a sandbox in memory asks for its PDS by port, so the PDS takes whichever is free as it binds.
describe("a reference PDS in a sandbox that doesn't listen", () => {
  it("starts whatever has taken the port it was last given", async () => {
    const dir = await mkdtemp(join(tmpdir(), "terrarium-reference-port-"));
    const { ports } = await sandboxPorts();

    try {
      {
        await using first = await createTerrarium({ dir, ports });

        await first.createAccount({ name: "rae", engine: "reference" });
      }

      const { references } = JSON.parse(
        await readFile(join(dir, "terrarium.json"), "utf8")
      ) as { references: { reference: { port: number } } };
      const taken = createServer();

      taken.listen(references.reference.port, "127.0.0.1");
      await once(taken, "listening");

      try {
        await using terrarium = await createTerrarium({ dir, ports });

        expect(
          (await terrarium.fetch(`https://${REFERENCE_HOST}/xrpc/_health`))
            .status
        ).toBe(200);
      } finally {
        taken.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 200_000);
});
