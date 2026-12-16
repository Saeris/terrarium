import type {
  ActorResolver,
  DidDocumentResolver,
  HandleResolver,
  LocalActorResolver
} from "@atcute/identity-resolver";
import type { OAuthSession } from "@atcute/oauth-node-client";
import type { PasswordSession } from "@atcute/password-session";
import { once } from "./lifetime";
import { approve, type Reach, type Signer } from "./oauth";

/**
 * Terrarium for apps and tests written with atcute: a session as an account, by its password or over OAuth with the scope an app asks for, and the sandbox's identity as atcute resolves it. Each takes the sandbox to reach, a Terrarium in this process or `{ fetch }` in one pointed at a sandbox elsewhere, and hands back atcute's own objects, for `new Client({ handler })` or for code that takes them.
 *
 * Each atcute package is loaded when it's first used, so a test installs only those it uses: `@atcute/password-session` for `passwordSession`, and `@atcute/oauth-node-client` and `@atcute/identity-resolver` for `oauthSession`, which resolves the account as `actorResolver` does.
 */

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

export interface OAuthSessionOptions {
  /** What the app asks for, as atcute's client metadata takes it: `atproto repo:com.example.note`, or a list such as atcute's `scope` helpers make. */
  readonly scope: string | readonly string[];
}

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
