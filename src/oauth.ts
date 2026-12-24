import type { Account } from "./terrarium";
import { inert } from "./inert";

/**
 * Approving an app's OAuth sign-in on an account's own PDS without a browser, as the person would on its page: what `signIn` from `@saeris/terrarium/playwright` does in a page, done over HTTP. Nothing here loads a sandbox, so a test process whose sandbox runs elsewhere imports it for free.
 */

/** How a helper reaches the sandbox: a Terrarium in this process, or `{ fetch }` in a process pointed at one with `@saeris/terrarium/register`. */
export interface Reach {
  readonly fetch: (
    input: string | URL | Request,
    init?: RequestInit
  ) => Promise<Response>;
}

/** What approving needs of an account: where its PDS is, which implementation runs it, and how to sign in there. As the sandbox gives it, in this process or from its control API's `GET /accounts/:name`. */
export type Signer = Pick<
  Account,
  "did" | "handle" | "endpoint" | "engine" | "password"
>;

/** The headers a browser sends with a top-level navigation, which the reference PDS's pages refuse a request without. */
const navigation = (site: "cross-site" | "same-origin"): Headers =>
  new Headers({
    "sec-fetch-mode": "navigate",
    "sec-fetch-site": site,
    "sec-fetch-dest": "document"
  });

/** A page's words, without its markup, as short as an error message should be. */
const wordsOf = (html: string): string =>
  html
    .replaceAll(/<(?<tag>script|style)\b[\s\S]*?<\/\k<tag>>/giu, " ")
    .replaceAll(/<[^>]+>/gu, " ")
    .replaceAll(/\s+/gu, " ")
    .trim()
    .slice(0, 500);

/** Where a redirect sends the browser, or nothing when the answer isn't one. */
const redirectOf = (response: Response, base: URL): URL | undefined => {
  const location = response.headers.get("location");

  return response.status >= 300 && response.status < 400 && location !== null
    ? new URL(location, base)
    : undefined;
};

/** Cirrus's consent page: one form, posted with the account's password and the acknowledgements the page asks for, as a person ticks them. */
const onCirrus = async (
  sandbox: Reach,
  account: Signer,
  authorization: URL
): Promise<URL> => {
  const page = await sandbox.fetch(authorization, {
    headers: navigation("cross-site"),
    redirect: "manual"
  });
  const sentBack = redirectOf(page, authorization);

  if (sentBack !== undefined) {
    return sentBack;
  }

  const html = await page.text();
  const allow = /<button\b[^>]*\bvalue="allow"[^>]*>/u.exec(html)?.[0];

  // A request the PDS refused outright (an unknown client, a redirect the client doesn't list) gets a page with no form.
  if (allow === undefined) {
    throw new Error(
      `${account.handle}'s PDS refused the authorization: ${wordsOf(html)}`
    );
  }

  if (/\bdisabled\b/u.test(allow)) {
    const warning =
      /class="permissions-warning"[^>]*>(?<said>[\s\S]*?)<\/div>/u.exec(html)
        ?.groups?.["said"] ?? html;

    throw new Error(
      `${account.handle}'s PDS can't show everything the app asks for: ${wordsOf(warning)}`
    );
  }

  const form = new URLSearchParams({
    request_uri: authorization.searchParams.get("request_uri") ?? "",
    client_id: authorization.searchParams.get("client_id") ?? "",
    password: account.password,
    action: "allow"
  });

  // Each "I understand" box the page shows before a broad grant, ticked, as `signIn` ticks them: Cirrus refuses the grant without them.
  for (const { groups } of html.matchAll(
    /name="acknowledge_risk" value="(?<grant>[^"]+)"/gu
  )) {
    form.append("acknowledge_risk", groups?.["grant"] ?? "");
  }

  const allowed = await sandbox.fetch(
    new URL(authorization.pathname, authorization),
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form,
      redirect: "manual"
    }
  );
  const back = redirectOf(allowed, authorization);

  if (back !== undefined) {
    return back;
  }

  const refusal = await allowed.text();
  const said =
    /class="error-message"[^>]*>(?<said>[\s\S]*?)<\/div>/u.exec(refusal)
      ?.groups?.["said"] ?? refusal;

  throw new Error(
    `${account.handle}'s PDS refused the sign-in: ${inert(wordsOf(said))}`
  );
};

/** The cookies one sign-in collects, as a browser keeps them for the PDS's host. */
const jar = (): {
  readonly header: () => string;
  readonly take: (response: Response) => void;
  readonly get: (name: string) => string | undefined;
} => {
  const cookies = new Map<string, string>();

  return {
    header: () =>
      [...cookies].map(([name, value]) => `${name}=${value}`).join("; "),
    take(response) {
      for (const cookie of response.headers.getSetCookie()) {
        const [pair = ""] = cookie.split(";");
        const at = pair.indexOf("=");

        if (at > 0) {
          cookies.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
        }
      }
    },
    get: (name) => cookies.get(name)
  };
};

/** Where the reference PDS's sign-in page sends its own requests. */
const API = "/@atproto/oauth-provider/~api";

/** The version of `@atproto/pds` the account's PDS runs, as its health check says, for an error that may come of a change in its private API. */
const versionOf = async (sandbox: Reach, endpoint: string): Promise<string> => {
  try {
    const health: unknown = await (
      await sandbox.fetch(`${endpoint}/xrpc/_health`)
    ).json();
    const version =
      typeof health === "object" && health !== null
        ? Reflect.get(health, "version")
        : undefined;

    return typeof version === "string" ? version : "of an unknown version";
  } catch {
    return "of an unknown version";
  }
};

/**
 * The reference PDS's sign-in page is a script that calls an API of the PDS's own: sign in, then consent, then the page is sent back to the app. That API isn't public, so each step's failure says which step it was, what the PDS answered, and the version it runs.
 */
const onReference = async (
  sandbox: Reach,
  account: Signer,
  authorization: URL
): Promise<URL> => {
  const cookies = jar();
  const { origin } = new URL(account.endpoint);
  const failed = async (step: string, response: Response): Promise<Error> => {
    const body = inert((await response.text()).slice(0, 2000));

    return new Error(
      `${account.handle}'s PDS, the reference PDS (@atproto/pds ${await versionOf(sandbox, account.endpoint)}), refused ${step}: ${String(response.status)} ${body}. Terrarium approves there through the API the PDS's own sign-in page calls, which isn't public and may change between versions; signIn from @saeris/terrarium/playwright approves through the page itself.`
    );
  };
  const call = async (
    step: string,
    endpoint: string,
    input: unknown
  ): Promise<unknown> => {
    const answer = await sandbox.fetch(`${origin}${API}${endpoint}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        // As the page's own script asks, from the authorization page.
        "sec-fetch-mode": "same-origin",
        "sec-fetch-site": "same-origin",
        "sec-fetch-dest": "empty",
        origin,
        referer: authorization.href,
        "x-csrf-token": cookies.get("csrf-token") ?? "",
        cookie: cookies.header()
      },
      body: JSON.stringify(input),
      redirect: "manual"
    });

    cookies.take(answer);

    if (!answer.ok) {
      throw await failed(step, answer);
    }

    return answer.json();
  };

  const page = await sandbox.fetch(authorization, {
    headers: navigation("cross-site"),
    redirect: "manual"
  });

  cookies.take(page);

  // It sends the browser straight back with an error for a request it won't take.
  const sentBack = redirectOf(page, authorization);

  if (sentBack !== undefined) {
    return sentBack;
  }

  if (!page.ok) {
    throw await failed("the authorization page", page);
  }

  await page.body?.cancel();

  await call("the sign-in", "/sign-in", {
    locale: "en",
    identifier: account.handle,
    password: account.password,
    remember: true
  });

  const consented = await call("the consent", "/consent", { did: account.did });
  const next =
    typeof consented === "object" && consented !== null
      ? Reflect.get(consented, "url")
      : undefined;

  if (typeof next !== "string") {
    throw new TypeError(
      `${account.handle}'s PDS, the reference PDS (@atproto/pds ${await versionOf(sandbox, account.endpoint)}), answered the consent without saying where to go next: ${JSON.stringify(consented)}. signIn from @saeris/terrarium/playwright approves through the page itself.`
    );
  }

  // The page then goes where the consent said, and the PDS sends it back to the app from there.
  const headers = navigation("same-origin");

  headers.set("referer", authorization.href);
  headers.set("cookie", cookies.header());

  const redirect = await sandbox.fetch(next, { headers, redirect: "manual" });
  const back = redirectOf(redirect, authorization);

  if (back === undefined) {
    throw await failed("sending the page back to the app", redirect);
  }

  return back;
};

/**
 * Approve an app's OAuth sign-in as `account`, on its own PDS, without a browser: the authorization URL the app would send a browser to (from atcute's `OAuthClient.authorize`, or any client's), approved as a person would on the PDS's page. On Cirrus, its consent form with the account's password; on the reference PDS, the API its sign-in page calls, signing in and then consenting. Whatever "I understand" box the page shows before a broad grant is ticked, as `signIn` ticks it.
 *
 * Resolves to where the PDS sends the browser back: the app's redirect URI with `code`, `state` and `iss`, for its callback; or with `error` and `error_description` when the PDS sends the browser back with a refusal, as the reference PDS does with a request approved already, so the app's handling of that can be tested. Throws, with what the PDS says, when it shows a refusal on its page instead, such as a wrong password, or Cirrus's for a request approved already. On the reference PDS, whose sign-in page's API isn't public, the error names the step that failed, what the PDS answered and the version of `@atproto/pds` it runs, since that API may change between versions; `signIn` approves through the page itself.
 *
 *     const { url } = await app.authorize({ target: { type: "account", identifier: alice.handle } });
 *     await app.callback((await approve(terrarium, alice, url)).searchParams);
 */
export const approve = async (
  sandbox: Reach,
  account: Signer,
  authorization: URL | string
): Promise<URL> => {
  const url = new URL(authorization);

  if (url.origin !== new URL(account.endpoint).origin) {
    throw new Error(
      `${url.href} isn't ${account.handle}'s PDS, which is at ${account.endpoint}: approve signs in where the account's DID document says its PDS is.`
    );
  }

  return account.engine === "reference"
    ? onReference(sandbox, account, url)
    : onCirrus(sandbox, account, url);
};
