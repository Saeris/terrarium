import {
  CompositeDidDocumentResolver,
  DohJsonHandleResolver,
  PlcDidDocumentResolver,
  WellKnownHandleResolver
} from "@atcute/identity-resolver";
import { http, HttpResponse } from "msw/http";
import { setupServer } from "msw/node";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { handlers } from "../msw";
import { createTerrarium, type Account, type Terrarium } from "../terrarium";
import { PROCESS_HOOK_MS } from "./hooks";

/**
 * Terrarium is meant to be invisible to the code under test, as Mock Service Worker is: an app keeps resolving DIDs at `plc.directory`, reading the PDS its DID document names, signing in with a password, and following Bluesky's Jetstream, and every one of those requests is answered by the sandbox. Nothing here is configured to point at Terrarium: the resolvers are atcute's defaults, and the rest is plain `fetch` and `WebSocket`.
 */

const NOTE = "dev.terrarium.test.note";

/** Every message on a socket, parsed, and a way to wait for the next. */
const messages = (
  socket: WebSocket
): { next(): Promise<Record<string, unknown>> } => {
  const queue: Record<string, unknown>[] = [];
  const waiting: ((message: Record<string, unknown>) => void)[] = [];

  socket.addEventListener("message", (event: { data: unknown }) => {
    const message = JSON.parse(String(event.data)) as Record<string, unknown>;
    const waiter = waiting.shift();

    if (waiter) {
      waiter(message);
    } else {
      queue.push(message);
    }
  });

  return {
    next: async () =>
      new Promise((resolve) => {
        const queued = queue.shift();

        if (queued) {
          resolve(queued);
        } else {
          waiting.push(resolve);
        }
      })
  };
};

/** A one-pixel PNG. */
const PICTURE = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64"
);

/** The name Slingshot means to keep for `resolveMiniDoc`. */
const STABLE = "blue.microcosm.identity.resolveMiniDoc";

/** What Slingshot says of an account, as Contrail asks it, or by another of the method's names. */
const miniDoc = async (
  identifier: string,
  method = "com.bad-example.identity.resolveMiniDoc"
): Promise<Response> =>
  fetch(
    `https://slingshot.microcosm.blue/xrpc/${method}?identifier=${identifier}`
  );

describe("terrarium behind Mock Service Worker", () => {
  let terrarium: Terrarium;
  let alice: Account;
  const server = setupServer();

  beforeAll(async () => {
    terrarium = await createTerrarium();
    alice = await terrarium.createAccount({ name: "alice" });
    server.use(
      ...handlers(terrarium),
      // An app's own mocks sit beside Terrarium's, for whatever isn't the Atmosphere.
      http.get("https://catalog.example.com/beers/one", () =>
        HttpResponse.json({ name: "One More" })
      )
    );
    server.listen({ onUnhandledFrame: "error" });
  }, PROCESS_HOOK_MS);

  afterAll(async () => {
    server.close();
    await terrarium.dispose();
  }, PROCESS_HOOK_MS);

  it("resolves an account's DID at plc.directory, as any resolver does", async () => {
    const document = await new CompositeDidDocumentResolver({
      methods: { plc: new PlcDidDocumentResolver() }
    }).resolve(alice.did as `did:plc:${string}`);

    expect(document.service?.[0]?.serviceEndpoint).toBe(
      "https://alice.terrarium.test"
    );
  });

  it("resolves its handle over DNS-over-HTTPS and from the handle's own host", async () => {
    await expect(
      new DohJsonHandleResolver({
        dohUrl: "https://cloudflare-dns.com/dns-query"
      }).resolve("alice.test")
    ).resolves.toBe(alice.did);
    await expect(
      new WellKnownHandleResolver().resolve("alice.test")
    ).resolves.toBe(alice.did);
  });

  it("resolves an account at a real domain the same way, with atcute's own resolvers", async () => {
    const site = await terrarium.createAccount({
      name: "site",
      handle: "example.com"
    });

    await expect(
      new DohJsonHandleResolver({
        dohUrl: "https://cloudflare-dns.com/dns-query"
      }).resolve("example.com")
    ).resolves.toBe(site.did);
    await expect(
      new WellKnownHandleResolver().resolve("example.com")
    ).resolves.toBe(site.did);
  }, 60_000);

  it("signs in with the password and writes as the account, at the PDS its DID document names", async () => {
    const session = (await (
      await fetch(
        "https://alice.terrarium.test/xrpc/com.atproto.server.createSession",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            identifier: "alice.test",
            password: alice.password
          })
        }
      )
    ).json()) as { accessJwt: string; did: string };

    expect(session.did).toBe(alice.did);

    const created = await fetch(
      "https://alice.terrarium.test/xrpc/com.atproto.repo.createRecord",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${session.accessJwt}`,
          "content-type": "application/json"
        },
        body: JSON.stringify({
          repo: alice.did,
          collection: NOTE,
          record: {
            $type: NOTE,
            text: "written through a session",
            createdAt: new Date().toISOString()
          }
        })
      }
    );

    expect(created.status).toBe(200);
  });

  it("delivers the account's writes on Bluesky's Jetstream address", async () => {
    const socket = new WebSocket(
      `wss://jetstream2.us-east.bsky.network/subscribe?wantedDids=${alice.did}&wantedCollections=${NOTE}`
    );
    const feed = messages(socket);

    await new Promise((resolve) => {
      socket.addEventListener("open", resolve);
    });
    await terrarium.seed("alice", [
      { collection: NOTE, record: { text: "on the stream" } }
    ]);

    // Earlier tests' writes may still be on their way: a live subscriber sees everything from when it connected.
    let event = await feed.next();

    while (
      (event["commit"] as { record?: { text?: string } } | undefined)?.record
        ?.text !== "on the stream"
    ) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- a stream's events are read one after another.
      event = await feed.next();
    }

    expect(event).toMatchObject({
      did: alice.did,
      kind: "commit",
      commit: { collection: NOTE, record: { text: "on the stream" } }
    });
    socket.close();
  });

  it("suggests the sandbox's accounts as someone types, from Bluesky's AppView address", async () => {
    await terrarium.seed("alice", [
      {
        collection: "app.bsky.actor.profile",
        rkey: "self",
        record: { displayName: "Alice Liddell" }
      }
    ]);

    const found = (await (
      await fetch(
        "https://public.api.bsky.app/xrpc/app.bsky.actor.searchActorsTypeahead?q=ali&limit=6"
      )
    ).json()) as { actors: unknown[] };

    expect(found.actors).toEqual([
      { did: alice.did, handle: "alice.test", displayName: "Alice Liddell" }
    ]);
  });

  // Indexers such as Contrail learn an account's handle from Slingshot, and show the account by its DID without one.
  it("tells an indexer an account's handle, PDS and key at Slingshot's address, by DID or by handle", async () => {
    const document = await new CompositeDidDocumentResolver({
      methods: { plc: new PlcDidDocumentResolver() }
    }).resolve(alice.did as `did:plc:${string}`);
    const expected = {
      did: alice.did,
      handle: "alice.test",
      pds: "https://alice.terrarium.test",
      signing_key: document.verificationMethod?.find(({ id }) =>
        id.endsWith("#atproto")
      )?.publicKeyMultibase
    };

    await expect((await miniDoc(alice.did)).json()).resolves.toEqual(expected);
    await expect((await miniDoc("alice.test")).json()).resolves.toEqual(
      expected
    );
    // Nobody the sandbox has, as Slingshot answers a handle that doesn't resolve.
    expect((await miniDoc("nobody.test")).status).toBe(400);
  });

  // Slingshot answers the same lookup as `blue.microcosm.identity.resolveMiniDoc`, the name it means to keep, and a client that calls that name first would otherwise find nobody's handle.
  it("tells an indexer the same at Slingshot's stable name for the method", async () => {
    const expected = await (await miniDoc(alice.did)).json();
    const byDid = await miniDoc(alice.did, STABLE);
    const byHandle = await miniDoc("alice.test", STABLE);

    expect([byDid.status, byHandle.status]).toEqual([200, 200]);
    await expect(byDid.json()).resolves.toEqual(expected);
    await expect(byHandle.json()).resolves.toEqual(expected);
    expect((await miniDoc("nobody.test", STABLE)).status).toBe(400);
  });

  // Apps show pictures from Bluesky's image CDN, which can't serve a blob only the sandbox has: every avatar and picture was broken.
  it("shows a picture an account uploaded at Bluesky's image CDN address, from her PDS", async () => {
    const { accessJwt } = (await (
      await fetch(
        "https://alice.terrarium.test/xrpc/com.atproto.server.createSession",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            identifier: alice.did,
            password: alice.password
          })
        }
      )
    ).json()) as { accessJwt: string };
    const { blob } = (await (
      await fetch(
        "https://alice.terrarium.test/xrpc/com.atproto.repo.uploadBlob",
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${accessJwt}`,
            "content-type": "image/png"
          },
          body: PICTURE
        }
      )
    ).json()) as { blob: { ref: { $link: string } } };

    // Kept, as a PDS keeps a blob a record uses.
    await terrarium.seed("alice", [
      {
        collection: "app.bsky.actor.profile",
        rkey: "self",
        record: { displayName: "Alice Liddell", avatar: blob }
      }
    ]);

    const picture = await fetch(
      `https://cdn.bsky.app/img/avatar/plain/${alice.did}/${blob.ref.$link}@jpeg`
    );

    expect(picture.status).toBe(200);
    expect(picture.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await picture.arrayBuffer())).toEqual(PICTURE);
    // Nobody's picture the sandbox has, rather than one from the network.
    expect(
      (
        await fetch(
          `https://cdn.bsky.app/img/avatar/plain/did:plc:nobody/${blob.ref.$link}@jpeg`
        )
      ).status
    ).toBe(404);
  });

  // A test file may make a sandbox per suite, each with its own handlers. Each call used to link every Jetstream address afresh, and each link leaves a listener on a channel Mock Service Worker shares across the process, so Node warned of a leak that wasn't the app's.
  it("gives sandbox after sandbox its handlers in one process without Node warning of a leak", async () => {
    const warnings: string[] = [];
    const warned = (warning: Error): void => {
      warnings.push(warning.name);
    };

    process.on("warning", warned);

    try {
      for (let sandbox = 0; sandbox < 3; sandbox++) {
        handlers(terrarium);
      }

      // Node says so on a later tick.
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
    } finally {
      process.off("warning", warned);
    }

    expect(warnings).not.toContain("MaxListenersExceededWarning");
  });

  it("leaves everything else to the app's own handlers", async () => {
    await expect(
      (await fetch("https://catalog.example.com/beers/one")).json()
    ).resolves.toEqual({ name: "One More" });
  });
});
