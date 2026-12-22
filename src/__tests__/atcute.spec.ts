import { spawn } from "node:child_process";
import {
  createHash,
  createPrivateKey,
  randomBytes,
  sign,
  type webcrypto
} from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
// com.atproto's lexicons, for typed calls, as an app registers them.
import "@atcute/atproto";
import { Client, ok } from "@atcute/client";
import { subscribeEvents } from "@atcute/jetstream";
import {
  isDid,
  isHandle,
  type Did,
  type Handle,
  type Nsid
} from "@atcute/lexicons/syntax";
import { MemoryStore } from "@atcute/oauth-node-client";
import { setupServer } from "msw/node";
import * as v from "valibot";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi
} from "vite-plus/test";
import {
  actorResolver,
  oauthSession,
  passwordSession,
  sandboxAt,
  storedSession,
  type StoredSession
} from "../atcute";
import { handlers } from "../msw";
import { startServer, type Server } from "../server";
import type {
  Account,
  EngineName,
  InProcessAccount,
  Terrarium
} from "../terrarium";
import manifest from "../../package.json" with { type: "json" };
import { PROCESS_HOOK_MS } from "./hooks";
import { sandboxPorts } from "./ports";

/**
 * An app or test written with atcute acts as an account in the sandbox in a line, rather than a hand-rolled `xrpc(nsid, { token })` or a browser: by its password, or over OAuth with the scope the app asks for, held to that scope by the account's own PDS. Each PDS is driven differently to approve a sign-in, so everything that touches one runs on both.
 */

const NOTE: Nsid = "dev.terrarium.test.note";
const OTHER: Nsid = "dev.terrarium.test.other";
const built = (entry: string): string =>
  fileURLToPath(new URL(`../../dist/${entry}.mjs`, import.meta.url));

/** An account's DID, as atcute's types have one. */
const didOf = ({ did }: Account): Did => {
  if (!isDid(did)) {
    throw new Error(`${did} isn't a DID.`);
  }

  return did;
};

/** An account's handle, as atcute's types have one. */
const handleOf = ({ handle }: Account): Handle => {
  if (!isHandle(handle)) {
    throw new Error(`${handle} isn't a handle.`);
  }

  return handle;
};

/** The atcute packages Terrarium leaves to a test to install, which nothing may load before it's asked for what needs one. */
const PEERS = Object.keys(manifest.peerDependencies)
  .filter((name) => name.startsWith("@atcute/"))
  .toSorted();

/** A stored OAuth session, as atcute keeps one: its tokens, and the key they're bound to. */
const storedSchema = v.object({
  dpopKey: v.custom<webcrypto.JsonWebKey>(
    (value) => typeof value === "object" && value !== null
  ),
  tokenSet: v.object({ access_token: v.string(), aud: v.string() })
});

/** The session atcute's OAuth client last stored, as `stored` heard it. */
const lastStored = (
  stored: readonly (readonly unknown[])[]
): v.InferOutput<typeof storedSchema> => {
  const saved = stored
    .map(([, value]) => v.safeParse(storedSchema, value))
    .findLast((parsed) => parsed.success);

  if (saved?.success !== true) {
    throw new Error("atcute stored no session this test could read.");
  }

  return saved.output;
};

const b64 = (bytes: Buffer | string): string =>
  Buffer.from(bytes).toString("base64url");

/**
 * Ask the account's PDS for its session with a token and the private key it's bound to, as the app holding them would: proved for this request, once more with the PDS's nonce if it asks for one. What a test needs to see whether the PDS still honours a token, apart from the session that held it.
 */
const askWith = async (
  terrarium: Terrarium,
  account: Account,
  token: string,
  key: webcrypto.JsonWebKey
): Promise<Response> => {
  const url = `${account.endpoint}/xrpc/com.atproto.server.getSession`;
  // The public key alone, as a proof carries it: a private key's other members, such as `key_ops: ["sign"]`, make it one Cirrus won't verify with.
  const jwk = { kty: key.kty, crv: key.crv, x: key.x, y: key.y };
  const proof = (nonce?: string): string => {
    const header = { typ: "dpop+jwt", alg: "ES256", jwk };
    const claims = {
      jti: b64(randomBytes(12)),
      htm: "GET",
      htu: url,
      iat: Math.floor(Date.now() / 1000),
      ath: b64(createHash("sha256").update(token).digest()),
      ...(nonce !== undefined && { nonce })
    };
    const body = `${b64(JSON.stringify(header))}.${b64(JSON.stringify(claims))}`;

    return `${body}.${b64(sign("sha256", Buffer.from(body), { key: createPrivateKey({ key, format: "jwk" }), dsaEncoding: "ieee-p1363" }))}`;
  };
  const first = await terrarium.fetch(url, {
    headers: { authorization: `DPoP ${token}`, dpop: proof() }
  });
  const nonce = first.headers.get("dpop-nonce");

  return first.status === 401 && nonce !== null
    ? terrarium.fetch(url, {
        headers: { authorization: `DPoP ${token}`, dpop: proof(nonce) }
      })
    : first;
};

/** In another process pointed at the sandbox, as a dev server or a test runner `terrarium start` serves: it reads the account from the control API and acts as it through the built package, with the process's own `fetch`. */
const ELSEWHERE = `
const [entry, control, name] = process.argv.slice(2);
const { oauthSession, passwordSession } = await import(entry);
const account = await (await fetch(control + "/accounts/" + name)).json();
const sandbox = { fetch: globalThis.fetch };
const write = async (session, collection) =>
  (await session.handle("/xrpc/com.atproto.repo.createRecord", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ repo: account.did, collection, record: { $type: collection, text: "from another process" } })
  })).status;
const said = {};
const password = await passwordSession(sandbox, account);
try {
  said.password = await write(password, "${OTHER}");
} finally {
  await password[Symbol.asyncDispose]();
}
try {
  const oauth = await oauthSession(sandbox, account, { scope: "atproto repo:${NOTE}" });
  try {
    said.oauth = await write(oauth, "${NOTE}");
    said.outside = await write(oauth, "${OTHER}");
  } finally {
    await oauth[Symbol.asyncDispose]();
  }
} catch (error) {
  said.refused = error.message.slice(0, error.message.indexOf(": 400") + 5);
}
console.log(JSON.stringify(said));
`;

/** A test process as the README's short form leaves it: a sandbox of its own, through the built package, and a session of each kind made inline and never let go. It writes with each, disposes the sandbox, says what it saw and which atcute packages had loaded before and after it asked for a session, and does nothing more, so it ends only once nothing holds it open. */
const INLINE = `
import { registerHooks } from "node:module";
const loaded = new Set();
registerHooks({
  load(url, context, next) {
    const name = /\\/node_modules\\/(@atcute\\/[^/]+)\\//.exec(url)?.[1];
    if (name !== undefined) loaded.add(name);
    return next(url, context);
  }
});
const [entry] = process.argv.slice(2);
const { createTerrarium } = await import(entry);
const terrarium = await createTerrarium();
const alice = await terrarium.createAccount({ name: "alice" });
const before = [...loaded];
const write = async (handler, collection) =>
  (await handler.handle("/xrpc/com.atproto.repo.createRecord", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ repo: alice.did, collection, record: { $type: collection, text: "inline" } })
  })).status;
const said = {
  password: await write(await alice.handler(), "${OTHER}"),
  oauth: await write(await alice.handler({ scope: "atproto repo:${NOTE}" }), "${NOTE}")
};
await terrarium.dispose();
console.log(JSON.stringify({ ...said, before, after: [...loaded] }));
`;

/** How long a process may take to end once it has nothing left to do: far longer than it takes, far shorter than the minute a cache's timer once held one open. */
const ENDS_WITHIN_MS = 10_000;

describe("atcute, acting as accounts in the sandbox", () => {
  let server: Server;
  let terrarium: Terrarium;
  let dir: string;
  const accounts = new Map<EngineName, InProcessAccount>();

  /** The account on `engine`. */
  const on = (engine: EngineName): InProcessAccount => {
    const found = accounts.get(engine);

    if (found === undefined) {
      throw new Error(`No account on ${engine}: the sandbox didn't start.`);
    }

    return found;
  };

  beforeAll(async () => {
    for (const entry of ["index", "atcute", "register", "reference-child"]) {
      if (!existsSync(built(entry))) {
        throw new Error(
          `${built(entry)} is missing: build with \`vp pack\` before testing atcute.`
        );
      }
    }

    dir = await mkdtemp(join(tmpdir(), "terrarium-atcute-"));
    await writeFile(join(dir, "elsewhere.mjs"), ELSEWHERE);
    await writeFile(join(dir, "inline.mjs"), INLINE);
    // Listening, so a process elsewhere can reach it too.
    server = await startServer(await sandboxPorts());
    ({ terrarium } = server);
    accounts.set("cirrus", await terrarium.createAccount({ name: "alice" }));
    accounts.set(
      "reference",
      await terrarium.createAccount({ name: "bob", engine: "reference" })
    );
  }, 120_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }, PROCESS_HOOK_MS);

  describe.each<EngineName>(["cirrus", "reference"])("on %s", (engine) => {
    it("signs in with the password, as atcute's own PasswordSession, which a Client writes with", async () => {
      const account = on(engine);

      await using session = await passwordSession(terrarium, account);
      const rpc = new Client({ handler: session });
      const created = await ok(
        rpc.post("com.atproto.repo.createRecord", {
          input: {
            repo: didOf(account),
            collection: OTHER,
            record: { $type: OTHER, text: "by password" }
          }
        })
      );

      expect(session.did).toBe(account.did);
      // At the PDS the account's DID document names, which is where its requests go.
      expect(session.dispatchUrl).toBe(account.endpoint);
      expect(created.uri).toMatch(`at://${account.did}/${OTHER}/`);
    }, 60_000);

    it("signs a password session out once, however often it's let go", async () => {
      const signOuts: string[] = [];
      const session = await passwordSession(
        {
          fetch: async (input, init) => {
            const request = new Request(input, init);

            if (request.url.endsWith("/com.atproto.server.deleteSession")) {
              signOuts.push(request.url);
            }

            return terrarium.fetch(request);
          }
        },
        on(engine)
      );

      await session[Symbol.asyncDispose]();
      await session[Symbol.asyncDispose]();

      expect(session.destroyed).toBe(true);
      expect(signOuts).toEqual([
        `${on(engine).endpoint}/xrpc/com.atproto.server.deleteSession`
      ]);
    }, 60_000);

    it("signs in over OAuth with the scope asked for, and the PDS holds the session to it", async () => {
      const account = on(engine);

      await using session = await oauthSession(terrarium, account, {
        scope: ["atproto", `repo:${NOTE}`]
      });
      const rpc = new Client({ handler: session });
      const write = async (collection: Nsid) =>
        rpc.post("com.atproto.repo.createRecord", {
          input: {
            repo: didOf(account),
            collection,
            record: { $type: collection, text: "over OAuth" }
          }
        });

      expect(session.did).toBe(account.did);
      await expect(session.getTokenInfo()).resolves.toMatchObject({
        scope: `atproto repo:${NOTE}`,
        // As atcute writes a URL: with its path.
        aud: `${account.endpoint}/`
      });
      await expect(write(NOTE)).resolves.toMatchObject({ ok: true });
      // What the app wasn't granted is refused by the PDS, as it would be on the network: a scope-limited test sees the refusal the real app would.
      await expect(write(OTHER)).resolves.toMatchObject({
        ok: false,
        status: 403,
        data:
          engine === "cirrus"
            ? {
                error: "InsufficientScope",
                message: `Missing required scope: repo:${OTHER}?action=create`
              }
            : {
                error: "ScopeMissingError",
                message: `Missing required scope "repo:${OTHER}?action=create"`
              }
      });
    }, 60_000);

    // Signing out revokes the session's tokens where the PDS offers a way to, as an app's sign-out does: the reference PDS names a revocation endpoint, and refuses the token after; Cirrus names none, so atcute has nowhere to revoke it, and it lasts until it expires, as it does on the network.
    it("signs out at the end of its scope, once however often it's let go, revoking its tokens where the PDS can", async () => {
      const account = on(engine);
      const stored = vi.spyOn(MemoryStore.prototype, "set");
      const session = await oauthSession(terrarium, account, {
        scope: "atproto"
      });
      // The tokens and key atcute stored for the session, to ask the PDS with apart from it.
      const { tokenSet, dpopKey } = lastStored(stored.mock.calls);
      const ask = async (): Promise<number> =>
        (await askWith(terrarium, account, tokenSet.access_token, dpopKey))
          .status;
      const metadata: unknown = await (
        await terrarium.fetch(
          `${account.endpoint}/.well-known/oauth-authorization-server`
        )
      ).json();

      // The PDS takes the request while the session lasts, so what it says after is the sign-out's doing.
      await expect(ask()).resolves.toBe(200);

      const signOut = vi.spyOn(session, "signOut");

      await session[Symbol.asyncDispose]();
      await session[Symbol.asyncDispose]();

      expect(signOut).toHaveBeenCalledOnce();

      if (engine === "reference") {
        expect(metadata).toMatchObject({
          revocation_endpoint: `${account.endpoint}/oauth/revoke`
        });
        await expect(ask()).resolves.toBe(401);
      } else {
        expect(metadata).not.toHaveProperty("revocation_endpoint");
        await expect(ask()).resolves.toBe(200);
      }
    }, 60_000);

    // What an app's server keeps of a sign-in is all a test has of it: the session was made in the app's process, by a client whose keys the test hasn't got. A test acts with it to see what the app was let do, which means it must neither be let do more, nor use up the app's refresh token, nor hide that the server has stopped honouring it by getting itself another.
    it("acts with a session an app's OAuth client stored, held to its scope, without refreshing it", async () => {
      const account = on(engine);
      const stores = vi.spyOn(MemoryStore.prototype, "set");
      const session = await oauthSession(terrarium, account, {
        scope: `atproto repo:${NOTE}`
      });
      const stored = lastStored(stores.mock.calls);
      const asked: { path: string; status: number }[] = [];
      const sandbox = {
        fetch: async (input: string | URL | Request, init?: RequestInit) => {
          const request = new Request(input, init);
          const response = await terrarium.fetch(request);

          asked.push({
            path: new URL(request.url).pathname,
            status: response.status
          });

          return response;
        }
      };
      const rpc = new Client({ handler: storedSession(sandbox, stored) });
      const write = async (collection: Nsid) =>
        rpc.post("com.atproto.repo.createRecord", {
          input: {
            repo: didOf(account),
            collection,
            record: { $type: collection, text: "from what was stored" }
          }
        });

      // The first write is sent again, body and all, when the PDS asks for its nonce, and the next has it already.
      await expect(write(NOTE)).resolves.toMatchObject({ ok: true });
      await expect(write(NOTE)).resolves.toMatchObject({ ok: true });
      await expect(write(OTHER)).resolves.toMatchObject({
        ok: false,
        status: 403
      });
      expect(asked.map(({ status }) => status)).toEqual([
        ...(engine === "reference" ? [401] : []),
        200,
        200,
        403
      ]);

      await session.signOut();
      await expect(write(NOTE)).resolves.toMatchObject(
        // Cirrus has no way to revoke a token, as above.
        engine === "reference" ? { ok: false, status: 401 } : { ok: true }
      );
      expect(new Set(asked.map(({ path }) => path))).toEqual(
        new Set(["/xrpc/com.atproto.repo.createRecord"])
      );
    }, 60_000);

    // The same test must read the same whichever process the sandbox is in: an account asked for by name, and its handler, which reach the sandbox by its address and not by this process's own fetch. An OAuth approval on the reference PDS can't be made from there, since Node's fetch won't say it's a navigation, so that must fail saying so rather than sign in as something less.
    it("gives an account at a sandbox it knows only the address of, with the handler it has in process", async () => {
      const account = on(engine);
      const alice = await sandboxAt(server.url).account(account.name);
      const rpc = new Client({ handler: await alice.handler() });
      const write = async (client: Client, collection: Nsid) =>
        client.post("com.atproto.repo.createRecord", {
          input: {
            repo: didOf(alice),
            collection,
            record: { $type: collection, text: "from elsewhere" }
          }
        });

      expect(alice).toMatchObject({ did: account.did, handle: account.handle });
      // Still its data, to pass on as it is.
      expect(Object.keys(alice)).not.toContain("handler");
      await expect(write(rpc, OTHER)).resolves.toMatchObject({ ok: true });

      const scoped = alice.handler({ scope: `atproto repo:${NOTE}` });

      if (engine === "reference") {
        await expect(scoped).rejects.toThrow("refused the authorization page");

        return;
      }

      const app = new Client({ handler: await scoped });

      await expect(write(app, NOTE)).resolves.toMatchObject({ ok: true });
      await expect(write(app, OTHER)).resolves.toMatchObject({
        ok: false,
        status: 403
      });
    }, 60_000);

    // The short form a test reaches for first: a client signed in as an account, and one with nobody signed in, a line each and nothing to let go. The anonymous one must reach the same PDS and carry no one's credentials, or a test of what the public sees would pass on what only the account sees.
    it("writes as an account through its handler, and reads it back at its PDS with nobody signed in", async () => {
      const account = on(engine);
      const rpc = new Client({ handler: await account.handler() });
      const anyone = new Client({ handler: terrarium.handler(account) });
      const record = (text: string) => ({
        repo: didOf(account),
        collection: OTHER,
        record: { $type: OTHER, text }
      });
      const created = await ok(
        rpc.post("com.atproto.repo.createRecord", {
          input: record("by handler")
        })
      );

      await expect(
        ok(
          anyone.get("com.atproto.repo.getRecord", {
            params: {
              repo: didOf(account),
              collection: OTHER,
              rkey: created.uri.split("/").at(-1) ?? ""
            }
          })
        )
      ).resolves.toMatchObject({
        uri: created.uri,
        value: { text: "by handler" }
      });
      await expect(
        anyone.post("com.atproto.repo.createRecord", {
          input: record("by nobody")
        })
      ).resolves.toMatchObject({ ok: false, status: 401 });
    }, 60_000);

    // Given a scope, the handler is an app's OAuth session, which the PDS holds to that scope as `oauthSession`'s: a test of a scoped app sees the refusal the real app would.
    it("signs an app in with the scope its handler is given, and the PDS refuses it the rest", async () => {
      const account = on(engine);

      await using app = await account.handler({
        scope: `atproto repo:${NOTE}`
      });
      const rpc = new Client({ handler: app });
      const write = async (collection: Nsid) =>
        rpc.post("com.atproto.repo.createRecord", {
          input: {
            repo: didOf(account),
            collection,
            record: { $type: collection, text: "scoped" }
          }
        });

      await expect(write(NOTE)).resolves.toMatchObject({ ok: true });
      await expect(write(OTHER)).resolves.toMatchObject({
        ok: false,
        status: 403
      });
    }, 60_000);
  });

  // An account is data that crosses processes: the state file, the control API's JSON, Vitest's `provide`, a structured clone. Its handler sits beside that data, not in it, so each still carries the account as it did, and a structured clone doesn't throw on a function.
  it("hands out accounts that are still their data: equal to it, serialised and cloned as it", () => {
    const account = on("cirrus");
    const data = { ...account };

    expect(Object.keys(account)).not.toContain("handler");
    // oxlint-disable-next-line unicorn/prefer-structured-clone -- JSON is what the control API and the state file carry, apart from a clone.
    expect(JSON.parse(JSON.stringify(account))).toStrictEqual(data);
    expect(structuredClone(account)).toStrictEqual(data);
    // However the sandbox hands it out, it's the same data, with a handler beside it.
    expect(terrarium.account(account.name)).toStrictEqual(data);
    expect(terrarium.accounts()).toContainEqual(data);
    expect(
      [
        account,
        terrarium.account(account.name),
        ...terrarium.accounts()
      ].filter((each) => typeof each?.handler !== "function")
    ).toEqual([]);
  });

  // Each client keeps the same things under names of its own, and a test hands over what it read as it is.
  it("takes a session as each OAuth client stores one, and refuses a key it can't prove with", async () => {
    const account = on("cirrus");
    const stores = vi.spyOn(MemoryStore.prototype, "set");

    // oxlint-disable-next-line eslint/no-unused-vars -- held for its scope, which is what `using` is for.
    await using _session = await oauthSession(terrarium, account, {
      scope: "atproto"
    });
    const { dpopKey, tokenSet } = lastStored(stores.mock.calls);
    const shapes: StoredSession[] = [
      // @atcute/oauth-node-client's StoredSession
      { dpopKey, tokenSet },
      // @atproto/oauth-client-node's NodeSavedSession
      { dpopJwk: dpopKey, tokenSet },
      // @atcute/oauth-browser-client's Session
      {
        dpopKey,
        token: { access: tokenSet.access_token },
        info: { aud: tokenSet.aud }
      }
    ];

    await expect(
      Promise.all(
        shapes.map(async (stored) =>
          (
            await storedSession(
              terrarium,
              stored
            )("/xrpc/com.atproto.server.getSession")
          ).json()
        )
      )
    ).resolves.toEqual(
      shapes.map(() => expect.objectContaining({ did: account.did }))
    );
    expect(() =>
      storedSession(terrarium, {
        dpopKey: { ...dpopKey, crv: "P-384" },
        tokenSet
      })
    ).toThrow("not P-256");
  }, 60_000);

  // A test whose sandbox is in another process, such as the app's dev server, holds no Terrarium to ask: by its address alone, it must see what `terrarium.handler` would show it, carry no one's credentials, and leave the process's own fetch, and so the rest of the test, as it was.
  it("reads with nobody signed in at a sandbox it knows only the address of, and signs in there", async () => {
    const account = on("cirrus");
    const { fetch: own } = globalThis;
    const sandbox = sandboxAt(server.url);
    const anyone = new Client({ handler: sandbox.handler(account) });
    const appview = new Client({
      handler: sandbox.handler("https://public.api.bsky.app")
    });

    await using session = await passwordSession(sandbox, account);
    const rpc = new Client({ handler: session });
    const input = {
      repo: didOf(account),
      collection: OTHER,
      record: { $type: OTHER, text: "from elsewhere" }
    };
    const { uri } = await ok(
      rpc.post("com.atproto.repo.createRecord", { input })
    );

    await expect(
      ok(
        anyone.get("com.atproto.repo.getRecord", {
          params: {
            repo: didOf(account),
            collection: OTHER,
            rkey: uri.split("/").at(-1) ?? ""
          }
        })
      )
    ).resolves.toMatchObject({ value: { text: "from elsewhere" } });
    await expect(
      anyone.post("com.atproto.repo.createRecord", { input })
    ).resolves.toMatchObject({ ok: false, status: 401 });
    await expect(
      ok(
        appview.get("com.atproto.identity.resolveHandle", {
          params: { handle: handleOf(account) }
        })
      )
    ).resolves.toEqual({ did: account.did });
    // Refused by the sandbox, never sent to the network.
    expect((await sandbox.fetch("https://example.com/")).status).toBe(403);
    expect(globalThis.fetch).toBe(own);
  }, 60_000);

  // A name that's not in the config is a slip in the test, best said where it's made.
  it("lists a sandbox's accounts by its address, and says when there's none by a name", async () => {
    const sandbox = sandboxAt(server.url);
    const listed = await sandbox.accounts();

    expect(listed.map(({ did }) => did)).toEqual(
      terrarium.accounts().map(({ did }) => did)
    );
    expect(listed.filter((each) => typeof each.handler !== "function")).toEqual(
      []
    );
    await expect(sandbox.account("nobody")).rejects.toThrow(
      `The sandbox at ${server.url}: There's no account called nobody.`
    );
  });

  it("says which sandbox it couldn't reach, and for what", async () => {
    await expect(
      sandboxAt("http://127.0.0.1:1").fetch("https://plc.directory/")
    ).rejects.toThrow(
      "Terrarium couldn't reach the sandbox at http://127.0.0.1:1 for https://plc.directory/."
    );
  });

  // Anywhere the sandbox answers, not only a PDS: Bluesky's AppView, where an app resolves a handle.
  it("reads with nobody signed in at any address the sandbox answers", async () => {
    const account = on("cirrus");
    const appview = new Client({
      handler: terrarium.handler("https://public.api.bsky.app")
    });

    await expect(
      ok(
        appview.get("com.atproto.identity.resolveHandle", {
          params: { handle: handleOf(account) }
        })
      )
    ).resolves.toEqual({ did: account.did });
  });

  // A session made inline is never let go. It must hold nothing that keeps the test process running once its sandbox is disposed, as atcute's default caches once did for a minute, and nothing that fails then; and the sandbox, built as it's published, must load no atcute package until a session is asked for, since each is an optional peer.
  it("leaves nothing open of sessions made inline, and loads atcute only for them", async () => {
    const child = spawn(process.execPath, [
      join(dir, "inline.mjs"),
      pathToFileURL(built("index")).href
    ]);
    let stdout = "";
    let stderr = "";
    /** What the process said once it was done: its last line. Cirrus's `workerd` prints a line of its own on stdout after a write, about an RPC stub it wasn't handed to dispose of, which isn't the session's. */
    const said = (): string | undefined => /^\{.*\}$/mu.exec(stdout)?.[0];
    const printed = Promise.withResolvers<undefined>();
    const ended = new Promise<number | null>((resolve) => {
      child.on("close", resolve);
    });

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();

      if (said() !== undefined) {
        printed.resolve(undefined);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    try {
      await Promise.race([printed.promise, ended]);

      // From when it has nothing left to do.
      const exit = await Promise.race([
        ended,
        sleep(ENDS_WITHIN_MS, "still running" as const, { ref: false })
      ]);

      expect(stderr).toBe("");
      expect(exit).toBe(0);
    } finally {
      child.kill();
    }

    const { before, after, ...wrote } = v.parse(
      v.object({
        password: v.number(),
        oauth: v.number(),
        before: v.array(v.string()),
        after: v.array(v.string())
      }),
      JSON.parse(said() ?? stdout)
    );

    expect(wrote).toEqual({ password: 200, oauth: 200 });
    expect(before.filter((name) => PEERS.includes(name))).toEqual([]);
    expect(after.filter((name) => PEERS.includes(name)).toSorted()).toEqual(
      PEERS
    );
  }, 60_000);

  describe("the sandbox's identity, as atcute resolves it", () => {
    // Resolving a DID checks the handle its document claims, both ways, as an OAuth client resolves the account it signs in.
    it("resolves an account to its handle, verified, and its own PDS", async () => {
      const account = on("cirrus");

      await expect(
        actorResolver(terrarium).resolve(didOf(account))
      ).resolves.toEqual({
        did: account.did,
        handle: account.handle,
        pds: `${account.endpoint}/`
      });
    });

    // An app that finds its own main account by a real domain's handle finds the sandbox's, which only the sandbox's answers to DNS over HTTPS and /.well-known give.
    it("resolves a handle at a real domain to the sandbox's account there", async () => {
      const site = await terrarium.createAccount({
        name: "site",
        handle: "atcute-site.dev"
      });

      await expect(
        actorResolver(terrarium).handleResolver.resolve("atcute-site.dev")
      ).resolves.toBe(site.did);
    }, 60_000);

    // A group host and an app's service are did:web, resolved by the document at their own host.
    it("resolves a did:web by the document at its host", async () => {
      const document = {
        "@context": ["https://www.w3.org/ns/did/v1"],
        id: "did:web:service.example.internal"
      };

      terrarium.mount("service.example.internal", async () =>
        Response.json(document)
      );

      await expect(
        actorResolver(terrarium).didDocumentResolver.resolve(
          "did:web:service.example.internal"
        )
      ).resolves.toMatchObject(document);
    });
  });

  it("carries @atcute/jetstream at Bluesky's address, unchanged, under Mock Service Worker", async () => {
    const msw = setupServer(...handlers(terrarium));
    const alice = on("cirrus");
    const stop = new AbortController();

    msw.listen({ onUnhandledFrame: "bypass" });

    try {
      const open = Promise.withResolvers<undefined>();
      const events = subscribeEvents({
        service: "wss://jetstream2.us-east.bsky.network",
        collections: [NOTE],
        kinds: ["commit"],
        onConnectionOpen: () => {
          open.resolve(undefined);
        },
        signal: stop.signal
      });
      const first = events.next();

      // Written once the socket is open, so the event is a live one.
      await open.promise;
      await terrarium.seed(alice.name, [
        { collection: NOTE, rkey: "jetstream", record: { text: "heard" } }
      ]);

      await expect(first).resolves.toMatchObject({
        value: {
          $type: "network.bsky.jetstream.subscribeEvents#commit",
          did: alice.did,
          collection: NOTE,
          rkey: "jetstream"
        }
      });
    } finally {
      stop.abort();
      msw.close();
    }
  }, 60_000);

  // A sandbox in another process, such as one `terrarium start` or the Vite plugin runs, reached from a process preloaded with @saeris/terrarium/register: the helpers take that process's own fetch. Its requests reach the sandbox through Node's own fetch, which sends `Sec-Fetch-Mode: cors` whatever a request asks, so the reference PDS's sign-in page and API, which ask for a navigation and a same-origin call, refuse an OAuth approval from there; Cirrus's form asks nothing of the kind.
  it.each<EngineName>(["cirrus", "reference"])(
    "acts as an account on %s from another process pointed at the sandbox",
    async (engine) => {
      const child = spawn(
        process.execPath,
        [
          "--import",
          pathToFileURL(built("register")).href,
          join(dir, "elsewhere.mjs"),
          pathToFileURL(built("atcute")).href,
          server.url,
          on(engine).name
        ],
        {
          env: {
            ...process.env,
            TERRARIUM_URL: server.url,
            // Nothing reaches past the sandbox, so what worked, worked there.
            TERRARIUM_UNOWNED: "refuse"
          }
        }
      );
      let stdout = "";
      let stderr = "";

      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      await new Promise((resolve) => {
        child.on("close", resolve);
      });

      expect(stderr).toBe("");
      expect(JSON.parse(stdout)).toEqual(
        engine === "cirrus"
          ? { password: 200, oauth: 200, outside: 403 }
          : {
              password: 200,
              refused: expect.stringMatching(
                /^bob\.reference\.test's PDS, the reference PDS \(@atproto\/pds \d+\.\d+\.\d+\), refused the authorization page: 400$/u
              )
            }
      );
    },
    60_000
  );
});
