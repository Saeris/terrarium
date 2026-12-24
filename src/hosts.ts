/**
 * The hostnames Terrarium answers for, as the network names them. A client under test keeps its real configuration (`plc.directory`, Bluesky's Jetstream) and an interceptor hands Terrarium whatever is addressed to these.
 */

/** Where did:plc documents live. */
export const PLC_HOST = "plc.directory";

/** Bluesky's public Jetstream instances: a client may be configured with any of them. `jetstream.<region>.bsky.network` is where `@bsky/jetstream` and Contrail look for v2 by default, and the numbered hosts are aliases of it. */
export const JETSTREAM_HOSTS: ReadonlySet<string> = new Set([
  "jetstream.us-east.bsky.network",
  "jetstream.us-west.bsky.network",
  "jetstream1.us-east.bsky.network",
  "jetstream2.us-east.bsky.network",
  "jetstream1.us-west.bsky.network",
  "jetstream2.us-west.bsky.network"
]);

/** The Jetstream a client gets when it asks Terrarium where to subscribe. */
export const JETSTREAM_URL = "wss://jetstream2.us-east.bsky.network/subscribe";

/** Where each account's PDS lives: `https://<name>.terrarium.test`. `.test` is reserved, so a request that slips past an interceptor fails to resolve instead of reaching anything real. */
export const PDS_DOMAIN = "terrarium.test";

/** DNS-over-HTTPS services clients resolve handles' `_atproto` TXT records through, and lexicons' `_lexicon` ones. */
export const DOH_HOSTS: ReadonlySet<string> = new Set([
  "cloudflare-dns.com",
  "mozilla.cloudflare-dns.com",
  "dns.google"
]);

/** Bluesky's AppView, for the parts of it apps use to find and show accounts. */
export const APPVIEW_HOSTS: ReadonlySet<string> = new Set([
  "public.api.bsky.app",
  "api.bsky.app"
]);

/** Slingshot, microcosm's identity and record cache, where indexers such as Contrail learn handles. */
export const SLINGSHOT_HOSTS: ReadonlySet<string> = new Set([
  "slingshot.microcosm.blue"
]);

/** Bluesky's image CDN, where apps show avatars, banners and pictures from. */
export const CDN_HOST = "cdn.bsky.app";

/** The domain under `prefix` that a DNS-over-HTTPS TXT query asks about, if that's what it is. */
const dohTxt = (url: URL, prefix: string): string | undefined => {
  if (
    !DOH_HOSTS.has(url.hostname) ||
    !["/dns-query", "/resolve"].includes(url.pathname)
  ) {
    return undefined;
  }

  const name = (url.searchParams.get("name") ?? "").replace(/\.$/u, "");
  const type = url.searchParams.get("type") ?? "A";

  return name.startsWith(prefix) && ["TXT", "16"].includes(type)
    ? name.slice(prefix.length)
    : undefined;
};

/** The `_atproto` handle a DNS-over-HTTPS query asks about, if that's what it is. */
export const dohHandle = (url: URL): string | undefined =>
  dohTxt(url, "_atproto.");

/** The lexicon authority a DNS-over-HTTPS query asks about, `_lexicon.<authority>`, if that's what it is: the DID whose repo publishes the lexicons under it. */
export const dohLexicon = (url: URL): string | undefined =>
  dohTxt(url, "_lexicon.");

/** The domain whose `_lexicon` record names the DID that publishes a lexicon: its NSID but the last segment, reversed. `com.example.room` is `example.com`'s, and `com.example.chat.message` is `chat.example.com`'s. */
export const lexiconAuthority = (nsid: string): string =>
  nsid.split(".").slice(0, -1).toReversed().join(".");

/** A DNS-over-HTTPS JSON answer, in full as Cloudflare and Google send it (resolvers check the flags): a DID as the TXT record at `queried` (such as `_atproto.alice.test`), or no such name. */
export const dohAnswer = (
  queried: string,
  did: string | undefined
): Response => {
  const name = `${queried}.`;

  return Response.json(
    {
      Status: did === undefined ? 3 : 0,
      TC: false,
      RD: true,
      RA: true,
      AD: false,
      CD: false,
      Question: [{ name, type: 16 }],
      ...(did !== undefined && {
        Answer: [{ name, type: 16, TTL: 300, data: `"did=${did}"` }]
      })
    },
    { headers: { "content-type": "application/dns-json" } }
  );
};

/** An IPv4 address in 127.0.0.0/8, whole: `127.attacker.example` is a name anyone can register. */
const LOOPBACK_V4 = /^127(?:\.\d{1,3}){3}$/u;

/** `::1`, or an IPv4 address in 127.0.0.0/8 mapped into IPv6, which `URL` writes in hexadecimal: `[::ffff:127.0.0.1]` is `[::ffff:7f00:1]`. */
const LOOPBACK_V6 = /^\[?::(?:1|ffff:7f[\da-f]{2}:[\da-f]{1,4})\]?$/u;

/** Addresses on this machine. The app under test and the sandbox's control API live here, so an interceptor refusing what Terrarium doesn't own lets these through. Given a `URL`'s `hostname`, which has every other spelling of an address, such as `127.1` or `2130706433`, written out in full. */
export const isLoopback = (hostname: string): boolean =>
  hostname === "localhost" ||
  hostname.endsWith(".localhost") ||
  LOOPBACK_V4.test(hostname) ||
  LOOPBACK_V6.test(hostname);

/** The header carrying the address a request forwarded to the control API's `/_proxy` was really for. Here, not with the control API, so that what forwards from a Worker (`./worker`) loads none of Node. */
export const PROXY_URL_HEADER = "x-terrarium-url";

/** Set on the answer to a forwarded request the sandbox doesn't own, so the interceptor that forwarded it can send it where it was going instead. */
export const PROXY_UNOWNED_HEADER = "x-terrarium-unowned";

/** What an interceptor does with a request for an address Terrarium doesn't own: let it reach the network, as Mock Service Worker does by default, or refuse it, which catches what's under test reaching the network by mistake. It doesn't contain hostile code: it stops what the interceptor sees, and there are ways around each. */
export type Unowned = "network" | "refuse";

/** Say on stderr that a request was refused, since the app under test may swallow the failure, and return what was said. */
export const refuse = (url: string | URL): string => {
  const message = `Terrarium refused a request to ${new URL(url).origin}, which it doesn't own.`;

  console.error(message);

  return message;
};

/** The reserved TLDs whose hosts are the sandbox's, as `isSandboxHost` says. */
export const SANDBOX_TLDS: readonly string[] = ["test", "internal"];

/**
 * Hosts under the reserved `.test` and `.internal` TLDs are always Terrarium's: they can't exist on the public internet, so nothing aimed at the sandbox can leak. Apps mount under either; `.internal` is the one OAuth clients accept for themselves, since atproto's OAuth libraries treat `.test` as a local hostname.
 */
export const isSandboxHost = (hostname: string): boolean =>
  SANDBOX_TLDS.some((tld) => hostname === tld || hostname.endsWith(`.${tld}`));

/**
 * Whether an address is the sandbox's, without asking a running sandbox: what an interceptor in another process decides by. A DNS-over-HTTPS lookup counts when the handle or lexicon authority it asks about is at a sandbox host.
 */
export const isSandboxAddress = (url: URL): boolean => {
  const name = dohHandle(url) ?? dohLexicon(url);

  return (
    url.hostname === PLC_HOST ||
    JETSTREAM_HOSTS.has(url.hostname) ||
    APPVIEW_HOSTS.has(url.hostname) ||
    SLINGSHOT_HOSTS.has(url.hostname) ||
    url.hostname === CDN_HOST ||
    isSandboxHost(url.hostname) ||
    (name !== undefined && isSandboxHost(name))
  );
};

/** A request for the DID a handle's own host vouches for: `https://<handle>/.well-known/atproto-did`. */
export const isWellKnownDid = (url: URL): boolean =>
  url.pathname === "/.well-known/atproto-did";

/**
 * Whether a request looks a handle up, at any domain: its well-known DID or its `_atproto` TXT record over DNS-over-HTTPS. An account can hold a real domain as its handle, so an interceptor in another process can't tell from the address alone whether the sandbox answers this one, and asks it.
 */
export const isHandleLookup = (url: URL): boolean =>
  isWellKnownDid(url) || dohHandle(url) !== undefined;
