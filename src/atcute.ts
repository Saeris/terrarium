import { createPrivateKey } from "node:crypto";
import type {
  ActorResolver,
  DidDocumentResolver,
  HandleResolver,
  LocalActorResolver
} from "@atcute/identity-resolver";
import type { OAuthSession } from "@atcute/oauth-node-client";
import type { PasswordSession } from "@atcute/password-session";
import * as v from "valibot";
import { accountIn } from "./account";
import { accountSchema } from "./config";
import { prover, wantsNonce } from "./dpop";
import { PROXY_URL_HEADER } from "./hosts";
import { once } from "./lifetime";
import { approve, type Reach, type Signer } from "./oauth";
import type { InProcessAccount, OAuthSessionOptions } from "./terrarium";

export type { OAuthSessionOptions } from "./terrarium";

/**
 * Terrarium for apps and tests written with atcute: a session as an account, by its password or over OAuth with the scope an app asks for, and the sandbox's identity as atcute resolves it. Each takes the sandbox to reach, a Terrarium in this process, `sandboxAt(control)` for one elsewhere, or `{ fetch }` in a process pointed at one, and hands back atcute's own objects, for `new Client({ handler })` or for code that takes them.
 *
 * Each atcute package is loaded when it's first used, so a test installs only those it uses: `@atcute/password-session` for `passwordSession`, and `@atcute/oauth-node-client` and `@atcute/identity-resolver` for `oauthSession`, which resolves the account as `actorResolver` does.
 */

/** A sandbox in another process: what this one asks of it, its accounts, and nobody signed in there. */
export interface RemoteSandbox extends Reach {
  /** Nobody signed in, for `new Client({ handler })`, at the service `at` names, as `terrarium.handler` is. */
  handler(
    at: { readonly endpoint: string } | string
  ): (pathname: string, init?: RequestInit) => Promise<Response>;
  /** Every account, as `terrarium.accounts` gives them. */
  accounts(): Promise<readonly InProcessAccount[]>;
  /** The account called `name`, as `terrarium.createAccount` gave it, its `handler` included. Throws if there's none: the sandbox is made already, by its config or by whoever started it, so a test asks only for one it expects. */
  account(name: string): Promise<InProcessAccount>;
}

/**
 * A sandbox in another process, such as one `terrarium start` or the Vite plugin runs, by its control API: its `fetch`, `handler` and accounts are the counterparts of a `terrarium`'s. Only what's asked through it reaches the sandbox, and an address the sandbox doesn't own is refused: the process's own `fetch` is left alone, so nothing has to be let go. Needs no atcute package but what an account's `handler` does.
 *
 *     const sandbox = sandboxAt("http://127.0.0.1:2580");
 *     const alice = await sandbox.account("alice");
 *     const rpc = new Client({ handler: await alice.handler() });
 *     const anyone = new Client({ handler: sandbox.handler(alice) });
 */
export const sandboxAt = (control: string): RemoteSandbox => {
  /** The control API's answer at `path`, asked for `what`. */
  const call = async (
    path: string,
    what: string,
    init: RequestInit = {}
  ): Promise<Response> => {
    try {
      return await fetch(new URL(path, control), init);
    } catch (error) {
      init.signal?.throwIfAborted();

      // "fetch failed" alone says neither where nor why.
      throw new Error(
        `Terrarium couldn't reach the sandbox at ${control} for ${what}.`,
        { cause: error }
      );
    }
  };
  /** The accounts at `path`, or a throw with what the sandbox said instead. */
  const read = async (path: string): Promise<unknown> => {
    const response = await call(path, path);

    if (!response.ok) {
      const { error } = v.parse(
        v.object({ error: v.string() }),
        await response.json()
      );

      throw new Error(`The sandbox at ${control}: ${error}`);
    }

    return response.json();
  };
  const ask: Reach["fetch"] = async (input, init) => {
    const request = new Request(input, init);
    const headers = new Headers(request.headers);

    headers.set(PROXY_URL_HEADER, request.url);

    return call("/_proxy", request.url, {
      method: request.method,
      headers,
      redirect: "manual",
      signal: request.signal,
      ...(request.body !== null && { body: await request.arrayBuffer() })
    });
  };
  const sandbox: RemoteSandbox = {
    fetch: ask,
    handler(at) {
      const service = new URL(typeof at === "string" ? at : at.endpoint);

      return async (pathname, init) => ask(new URL(pathname, service), init);
    },
    accounts: async () =>
      v
        .parse(v.array(accountSchema), await read("/accounts"))
        .map((data) => accountIn(sandbox, data)),
    account: async (name) =>
      accountIn(
        sandbox,
        v.parse(
          accountSchema,
          await read(`/accounts/${encodeURIComponent(name)}`)
        )
      )
  };

  return sandbox;
};

/** Where the sandbox answers a handle's DNS lookups over HTTPS, as the network's resolvers ask Cloudflare. */
const DOH = "https://cloudflare-dns.com/dns-query";

/** Whether a DID is one, as atcute's types have it: `did:<method>:<id>`. */
const isDid = (did: string): did is `did:${string}:${string}` =>
  /^did:[a-z]+:\S+$/u.test(did);

/** An actor resolver, with the handle and DID document resolvers it resolves by, as `LocalActorResolver` has them: an OAuth client takes the whole, and a space reader its DID document resolver. */
export interface SandboxResolver extends ActorResolver {
  readonly handleResolver: HandleResolver;
  readonly didDocumentResolver: DidDocumentResolver;
}

/**
 * The sandbox's identity as atcute resolves it, for code that takes a resolver: a handle by its `/.well-known/atproto-did` and by DNS over HTTPS, as a handle at a real domain is answered, and a DID by the PLC directory or, for a `did:web` such as a group host's, its own document.
 *
 *     const oauth = new OAuthClient({ ...options, actorResolver: actorResolver(terrarium), fetch: terrarium.fetch });
 */
export const actorResolver = (sandbox: Reach): SandboxResolver => {
  const made = once(async (): Promise<LocalActorResolver> => {
    const {
      CompositeDidDocumentResolver,
      CompositeHandleResolver,
      DohJsonHandleResolver,
      LocalActorResolver: Local,
      PlcDidDocumentResolver,
      WebDidDocumentResolver,
      WellKnownHandleResolver
    } = await import("@atcute/identity-resolver");
    const { fetch } = sandbox;

    return new Local({
      handleResolver: new CompositeHandleResolver({
        methods: {
          http: new WellKnownHandleResolver({ fetch }),
          dns: new DohJsonHandleResolver({ dohUrl: DOH, fetch })
        }
      }),
      didDocumentResolver: new CompositeDidDocumentResolver({
        methods: {
          plc: new PlcDidDocumentResolver({ fetch }),
          web: new WebDidDocumentResolver({ fetch })
        }
      })
    });
  });

  return {
    resolve: async (actor, options) => (await made()).resolve(actor, options),
    handleResolver: {
      resolve: async (handle, options) =>
        (await made()).handleResolver.resolve(handle, options)
    },
    didDocumentResolver: {
      resolve: async (did, options) =>
        (await made()).didDocumentResolver.resolve(did, options)
    }
  };
};

/**
 * Signed in as `account` with its password, as a bot or a script signs in: atcute's own `PasswordSession`, at the PDS its DID document names, which `new Client({ handler })` takes. The end of an `await using` scope signs it out.
 *
 *     await using alice = await passwordSession(terrarium, aliceAccount);
 *     const rpc = new Client({ handler: alice });
 */
export const passwordSession = async (
  sandbox: Reach,
  account: Pick<Signer, "did" | "endpoint" | "password">
): Promise<PasswordSession> => {
  const { PasswordSession: Session } = await import("@atcute/password-session");

  return Session.login(
    {
      service: account.endpoint,
      identifier: account.did,
      password: account.password
    },
    { fetch: sandbox.fetch }
  );
};

/** Where atproto's loopback client is sent back to: never followed, since `approve` answers where a browser would be sent. */
const LOOPBACK = "http://127.0.0.1/callback";

/**
 * An app signed in as `account` over OAuth, asking for `scope`: atcute's own `OAuthSession`, with DPoP-bound tokens for what the account's PDS granted, as an app gets one, for code that takes a session or for `new Client({ handler })`. The app is atproto's loopback client (`http://localhost`), which has no metadata document to serve, so nothing has to be put inside the sandbox; the sign-in is approved without a browser, as `approve` from `@saeris/terrarium/oauth` does it. The end of an `await using` scope signs it out, once however often it's let go, revoking its tokens where the PDS offers a way to: the reference PDS does, and Cirrus names no revocation endpoint, so a token it gave lasts until it expires, as on the network.
 *
 *     await using alice = await oauthSession(terrarium, aliceAccount, { scope: "atproto repo:com.example.note" });
 *     const rpc = new Client({ handler: alice });
 */
export const oauthSession = async (
  sandbox: Reach,
  account: Signer,
  { scope }: OAuthSessionOptions
): Promise<OAuthSession & AsyncDisposable> => {
  const { MemoryStore, OAuthClient } =
    await import("@atcute/oauth-node-client");
  const client = new OAuthClient({
    metadata: {
      redirect_uris: [LOOPBACK],
      scope: typeof scope === "string" ? scope : scope.join(" ")
    },
    actorResolver: actorResolver(sandbox),
    // Each its own, with no expiry: the client lives as long as the session, and the caches it would make itself each keep a timer that holds the process open for a minute after the session is done with.
    stores: {
      sessions: new MemoryStore(),
      states: new MemoryStore(),
      dpopNonces: new MemoryStore(),
      asMetadata: new MemoryStore(),
      prMetadata: new MemoryStore()
    },
    fetch: sandbox.fetch
  });
  const { did } = account;

  if (!isDid(did)) {
    throw new Error(
      `${did} isn't a DID: oauthSession signs in an account as the sandbox gives it.`
    );
  }

  const { url } = await client.authorize({
    target: { type: "account", identifier: did }
  });
  const { session } = await client.callback(
    (await approve(sandbox, account, url)).searchParams
  );

  return Object.assign(session, {
    [Symbol.asyncDispose]: once(async () => session.signOut())
  });
};

/** A session's private DPoP key as OAuth clients keep it, a JWK: on P-256, which every atproto server takes and atproto's clients make. */
export interface StoredKey {
  readonly kty?: string | undefined;
  readonly crv?: string | undefined;
  readonly x?: string | undefined;
  readonly y?: string | undefined;
  readonly d?: string | undefined;
}

const keySchema = v.object({
  kty: v.literal("EC"),
  crv: v.literal(
    "P-256",
    ({ received }) =>
      `The stored session's DPoP key is on ${received}, not P-256, which storedSession proves with.`
  ),
  x: v.string(),
  y: v.string(),
  d: v.string("The stored session's DPoP key is a public one.")
});

interface StoredTokens {
  readonly access_token: string;
  /** Where the token is for: the account's PDS, or a group's host. */
  readonly aud: string;
}

/** What an app's OAuth client keeps of a session, as much of it as acting with it takes: a `StoredSession` of `@atcute/oauth-node-client`'s, a `Session` of `@atcute/oauth-browser-client`'s, or a `NodeSavedSession` of `@atproto/oauth-client-node`'s. */
export type StoredSession =
  | { readonly dpopKey: StoredKey; readonly tokenSet: StoredTokens }
  | { readonly dpopJwk: StoredKey; readonly tokenSet: StoredTokens }
  | {
      readonly dpopKey: StoredKey;
      readonly token: { readonly access: string };
      readonly info: { readonly aud: string };
    };

/**
 * An app's own session, from what its OAuth client stored, for `new Client({ handler })`: whoever it's signed in as, an account or a group, at the server its token is for, each request proved with the session's key, and once more with the server's nonce when it asks for one.
 *
 *     const app = new Client({ handler: storedSession(terrarium, await sessions.get(alice.did)) });
 *
 * The session stays the app's. It's never refreshed, since a refresh token works once: spending it here would sign the app out. So a token that has expired, or that the server no longer honours, is answered with the server's 401, for a test to see.
 */
export const storedSession = (
  sandbox: Reach,
  stored: StoredSession
): ((pathname: string, init?: RequestInit) => Promise<Response>) => {
  const jwk = "dpopJwk" in stored ? stored.dpopJwk : stored.dpopKey;
  const { token, aud } =
    "tokenSet" in stored
      ? { token: stored.tokenSet.access_token, aud: stored.tokenSet.aud }
      : { token: stored.token.access, aud: stored.info.aud };

  const proof = prover(
    createPrivateKey({ key: v.parse(keySchema, jwk), format: "jwk" })
  );
  let nonce: string | undefined;

  return async (pathname, init) => {
    const request = new Request(new URL(pathname, aud), init);
    const { origin, pathname: path } = new URL(request.url);
    // Read once, so it can be sent twice.
    const body =
      request.body === null ? undefined : await request.arrayBuffer();
    const send = async (): Promise<Response> => {
      const headers = new Headers(request.headers);

      headers.set("authorization", `DPoP ${token}`);
      headers.set(
        "dpop",
        proof(request.method, `${origin}${path}`, nonce, token)
      );

      const response = await sandbox.fetch(request.url, {
        method: request.method,
        headers,
        redirect: request.redirect,
        signal: request.signal,
        ...(body !== undefined && { body })
      });

      nonce = response.headers.get("dpop-nonce") ?? nonce;

      return response;
    };
    const first = await send();

    return first.status === 401 && wantsNonce(first) ? send() : first;
  };
};
