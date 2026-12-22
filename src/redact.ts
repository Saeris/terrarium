/**
 * What the event log keeps of what passed through it, with anything secret taken out: headers, URLs, and whatever a service or a process said in words. The log's file is made to be uploaded when a CI job fails, so what can be listed is kept only when it's known to be safe (headers, and the parameters of a URL that isn't an XRPC call), and what can't be, which is text, is searched for what's named or shaped like a secret.
 *
 * Everything here gives back what it was given when there's nothing to take out, and gives the same again for what it has already cleaned, since the log cleans its file each time it opens it. Every expression takes time in proportion to what it searches, whatever that is: a process prints what it likes, and it's searched in the sandbox's own process.
 */

export const REDACTED = "[redacted]";

/** The headers whose values are kept. Any other is kept as there, with its value redacted: every service names its own secrets, so no list of those is ever whole. */
const SAFE_HEADERS: ReadonlySet<string> = new Set([
  // What was asked for, and what came.
  "accept",
  "accept-encoding",
  "accept-language",
  "allow",
  "cache-control",
  "content-encoding",
  "content-language",
  "content-length",
  "content-type",
  "date",
  "transfer-encoding",
  "vary",
  // Who asked, and where: `referer` and the others with a URL in them have it redacted as a URL.
  "content-location",
  "host",
  "link",
  "location",
  "origin",
  "referer",
  "sec-fetch-dest",
  "sec-fetch-mode",
  "sec-fetch-site",
  "sec-fetch-user",
  "user-agent",
  "x-forwarded-host",
  "x-forwarded-proto",
  // Why a browser wouldn't let a page read an answer.
  "access-control-allow-credentials",
  "access-control-allow-headers",
  "access-control-allow-methods",
  "access-control-allow-origin",
  "access-control-expose-headers",
  "access-control-max-age",
  "access-control-request-headers",
  "access-control-request-method",
  // A WebSocket asked for the wrong way.
  "connection",
  "upgrade",
  // Atproto's own, by name rather than by prefix, so one that carries a credential isn't kept for being called `atproto-`.
  "atproto-accept-labelers",
  "atproto-content-labelers",
  "atproto-proxy",
  "atproto-repo-rev",
  // Why a server refused, and when it will take another. A DPoP nonce is a challenge the server gives anyone who asks, worth nothing without the client's key, and a client sending a stale one shows only beside the one it was given.
  "dpop-nonce",
  "ratelimit-limit",
  "ratelimit-policy",
  "ratelimit-remaining",
  "ratelimit-reset",
  "retry-after",
  "www-authenticate"
]);

/** The parameters whose values are kept in a URL that isn't an XRPC call: OAuth's that aren't secret, and those of the lookups, the PLC directory and Jetstream. `request_uri` isn't one, since whoever has it can take up the sign-in it names, nor `code_challenge`, which says nothing to a reader. */
const SAFE_PARAMS: ReadonlySet<string> = new Set([
  "actor",
  "after",
  "aud",
  "cid",
  "client_id",
  "code_challenge_method",
  "collection",
  "compress",
  "count",
  "cursor",
  "did",
  "error",
  "error_description",
  "format",
  "grant_type",
  "handle",
  "iss",
  "kinds",
  "limit",
  "lxm",
  "maxMessageSizeBytes",
  "name",
  "page",
  "prompt",
  "redirect_uri",
  "repo",
  "requireHello",
  "resource",
  "response_mode",
  "response_type",
  "rkey",
  "scope",
  "type",
  "uri",
  "wantedCollections",
  "wantedDids"
]);

/** What's in the name of an XRPC parameter whose value may be secret, or let someone finish a sign-in: any other is kept. Not `rkey`, `keyword` or `author`, which have the look of one. */
const SECRET_PARAM =
  "token|code|secret|pass|assertion|(?<!r)key(?!word)|(?<![a-z])sig(?![a-z])|signature|state|verifier|nonce|jwt|auth(?!or)|credential|cookie|session|bearer|proof|email";

/** What's in a name that's secret wherever it's written. Fewer than a parameter's, since `code: 'ECONNREFUSED'` and `state: 'ready'` are what output is read for. */
const SECRET_NAME =
  "token(?!_?type|_?endpoint)|secret|passw|passphrase|(?<![a-z])pass(?![a-z])|assertion|verifier|jwt|credential|(?:api|access|private|signing|rotation)[_-]?key|authorization|cookie|signature";

const secretParam = new RegExp(SECRET_PARAM, "iu");

/** A whole URL in some text. */
const URLS = /https?:\/\/[^\s"'<>\\`]+/giu;

/** A parameter in some text that's named like a secret: the query of a URL with no host, as a server logs a request's. */
const PARAMS = new RegExp(
  `(?<=[?&])(?=[^=&?\\s]*(?:${SECRET_PARAM}))(?<name>[^=&?\\s]+=)[^\\s&"'<>;,\\\\]+`,
  "giu"
);

/** `name=value`, as an environment variable is written. One in quotes is a field's (`FIELDS`), so it's taken out to the end of them. */
const PAIRS = new RegExp(
  `(?<![\\w-])(?=[\\w-]*(?:${SECRET_NAME}))(?<name>[\\w-]+=)[^\\s&"'<>;,\\\\]+`,
  "giu"
);

/** `"name":"value"`, `name: 'value'` and `name="value"`, as JSON has it, as Node prints an object and as a header has it, to the quote that ends it or where it was cut short. */
const FIELDS = new RegExp(
  `(?<![\\w-])(?=[\\w-]*(?:${SECRET_NAME}))(?<name>[\\w-]+\\\\{0,3}["']?\\s*[:=]\\s*\\\\{0,3})(?:"[^"\\\\]*(?:\\\\.[^"\\\\]*)*|'[^'\\\\]*(?:\\\\.[^'\\\\]*)*)`,
  "gisu"
);

/** A `cookie` or `set-cookie` header as it's written, to the end of the line. */
const COOKIES = /(?<name>cookie\s*:\s*)(?<value>[^\r\n"']+)/giu;

/** An `authorization` header's scheme and what follows it: with a digit in it, as `Basic authentication` isn't. */
const SCHEMES =
  /(?<scheme>\b(?:basic|bearer|dpop)\s+)(?=[\w.~+/=-]*\d)[\w.~+/=-]{16,}/giu;

const JWTS = /(?<![\w-])eyJ[\w-]+\.[\w-]+(?:\.[\w-]*)*/gu;

/** How long a run of letters and digits is before it's taken for a token: a DID's 24 and a record key's 13 are well under it, and 16 random bytes in hex are 32. */
const TOKEN_LENGTH = 32;

/** Anything long enough to be a token, with what says a DID's key is public. */
const RUNS = /(?<![\w+-])(?:did:key:)?[\w+-]{32,}={0,2}/gu;

/** Letters and digits with nothing between them, 32 or more, that aren't a CID: hex, or the end of a token with a prefix. */
const UNBROKEN =
  /(?<![a-z\d])(?!baf[a-z2-7]{56}(?![a-z\d]))(?=[a-z]*\d)(?=\d*[a-z])[a-z\d]{32,}/iu;

/** A run of characters as a token has them, where a long name in words, a UUID, a CID or a rule across a page doesn't. */
const isToken = (run: string): boolean =>
  !run.startsWith("did:key:") &&
  ((/[A-Z]/u.test(run) && /[a-z]/u.test(run) && /\d/u.test(run)) ||
    UNBROKEN.test(run));

/** Text without what's shaped like a token: a JWT, or a long run of letters and digits. What a request's path is searched for, as every request's is. */
export const withoutTokens = (text: string): string =>
  text.length < TOKEN_LENGTH
    ? text
    : (text.includes("eyJ")
        ? text.replaceAll(JWTS, REDACTED)
        : text
      ).replaceAll(RUNS, (run) => (isToken(run) ? REDACTED : run));

/** What `parameter` was given, if it may be kept: anything not known to be safe is redacted, but in an XRPC call only what's named like a secret. An app's own lexicon names its parameters, and what a failed call was asked is the first thing to look at, while an XRPC call's credentials go in its headers. */
const valueOf = (parameter: string, value: string, xrpc: boolean): string =>
  value === ""
    ? value
    : (xrpc ? secretParam.test(parameter) : !SAFE_PARAMS.has(parameter))
      ? REDACTED
      : // oxlint-disable-next-line eslint/no-use-before-define -- a parameter's value can be a URL, whose parameters can be too.
        redactText(value);

const XRPC_PATH = /^(?:[^/]*\/\/[^/]*)?\/xrpc\/[^/]+$/u;

/**
 * A URL, whole or relative, as it was written but for what's secret in it: its user and password, its fragment, which a redirect can carry a token in, and the values of its parameters that aren't kept (`valueOf`).
 */
export const redactUrl = (url: string): string => {
  const [whole = ""] = url.split("#", 1);
  const at = whole.indexOf("?");
  const path = withoutTokens(
    (at === -1 ? whole : whole.slice(0, at)).replace(
      /^(?<scheme>(?:[a-z][\w.+-]*:)?\/\/)[^/\\]*@/iu,
      "$<scheme>"
    )
  );

  if (at === -1) {
    return path;
  }

  const xrpc = XRPC_PATH.test(path);
  const query = whole
    .slice(at + 1)
    .split("&")
    .map((pair) => {
      const [[name, value] = ["", ""]] = new URLSearchParams(pair);
      const kept = valueOf(name, value, xrpc);

      return kept === value
        ? pair
        : `${pair.split("=", 1)[0] ?? ""}=${kept === REDACTED ? kept : encodeURIComponent(kept)}`;
    });

  return `${path}?${query.join("&")}`;
};

/** A URL's parameters, by name, without what's secret. */
export const redactQuery = (
  path: string,
  parameters: Iterable<[string, string]>
): Record<string, string> => {
  const xrpc = XRPC_PATH.test(path);
  const query: Record<string, string> = {};

  for (const [name, value] of parameters) {
    query[name] = valueOf(name, value, xrpc);
  }

  return query;
};

/** What a service or a process said, without what's named or shaped like a secret in it. Each search is made only of text with the sign it can't match without, since most of what's kept, headers above all, has none. */
export const redactText = (text: string): string => {
  let kept = text;

  if (kept.includes("://")) {
    kept = kept.replaceAll(URLS, redactUrl);
  }

  if (kept.includes("=")) {
    kept = kept
      .replaceAll(PARAMS, `$<name>${REDACTED}`)
      .replaceAll(PAIRS, `$<name>${REDACTED}`);
  }

  if (kept.includes("'") || kept.includes('"')) {
    kept = kept.replaceAll(
      FIELDS,
      (field: string, name: string) =>
        // With the quote its value opened with.
        `${name}${field.charAt(name.length)}${REDACTED}`
    );
  }

  if (kept.includes(":")) {
    kept = kept.replaceAll(
      COOKIES,
      (cookie: string, name: string, value: string) =>
        value.includes("=") ? `${name}${REDACTED}` : cookie
    );
  }

  if (kept.includes(" ")) {
    kept = kept.replaceAll(SCHEMES, `$<scheme>${REDACTED}`);
  }

  return withoutTokens(kept);
};

/** How an `authorization` header says what kind it is, when it does: only one that's a scheme's name, with something after it, since plenty of services take a bare key there. */
export const schemeOf = (
  authorization: string | null | undefined
): string | undefined =>
  /^(?<scheme>basic|bearer|digest|dpop|negotiate|signature|token)\s+\S/iu.exec(
    authorization ?? ""
  )?.groups?.["scheme"];

const headerOf = (name: string, value: string): string => {
  if (name === "authorization") {
    return [schemeOf(value), REDACTED].filter(Boolean).join(" ");
  }

  if (!SAFE_HEADERS.has(name)) {
    return REDACTED;
  }

  switch (name) {
    // As long and random as a token, and kept all the same.
    case "dpop-nonce": {
      return value;
    }
    case "content-location":
    case "location":
    case "referer": {
      return redactUrl(value);
    }
    case "link": {
      return value.replaceAll(
        /<(?<url>[^<>]*)>/gu,
        (_, url: string) => `<${redactUrl(url)}>`
      );
    }
    default: {
      return redactText(value);
    }
  }
};

/** Every header by name, with its value when it's one that's safe to keep. */
export const redactHeaders = (
  headers: Iterable<[string, string]>
): Record<string, string> => {
  const kept: Record<string, string> = {};

  for (const [name, value] of headers) {
    kept[name] = headerOf(name, value);
  }

  return kept;
};
