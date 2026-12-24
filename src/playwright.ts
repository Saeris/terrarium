import type {
  BrowserContext,
  Locator,
  Page,
  Request as PageRequest,
  Route
} from "playwright-core";
import { chromeFlags, proxyOf } from "./browser";
import { observe } from "./events";
import { JETSTREAM_HOSTS, isLoopback, refuse, type Unowned } from "./hosts";
import { accept, SUBSCRIBE } from "./jetstream-socket";
import { SUBSCRIBE_EVENTS } from "./jetstream-v2";
import { once } from "./lifetime";
import { redirectedHeaders } from "./redirect";
import {
  consoleOf,
  DEFAULT_GROUP_HOST,
  groupHostNames
} from "./engines/group-host-names";
import type { Account, Group, Terrarium } from "./terrarium";

/**
 * Terrarium inside a Playwright browser: every request a page makes to an address Terrarium owns is answered by the sandbox, including top-level navigations, so an OAuth redirect to an account's PDS lands on that PDS's real sign-in page. Bluesky's Jetstream addresses are answered too, over WebSocket. Nothing else is touched.
 *
 *     await route(context, terrarium);
 *     await page.goto("https://your.app/");
 *
 * The page needs no configuration and can't tell: there's no TLS or DNS involved, because Playwright hands the request over before it reaches the network.
 */
const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** What the sandbox's event log calls a page's requests. */
const FROM = "playwright";

/** As many redirects as a browser follows before giving up. */
const MAX_REDIRECTS = 20;

interface Fulfilment {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: Buffer | string;
}

/** A response's cookies, as Playwright takes them: separate cookies on separate lines. Joined with commas, as `Headers` joins them, a cookie with an expiry date breaks. */
const cookiesOf = (response: Response): Record<string, string> => {
  const cookies = response.headers.getSetCookie();

  return cookies.length > 0 ? { "set-cookie": cookies.join("\n") } : {};
};

const fulfilment = async (response: Response): Promise<Fulfilment> => ({
  status: response.status,
  headers: {
    ...Object.fromEntries(response.headers),
    ...cookiesOf(response)
  },
  body: Buffer.from(await response.arrayBuffer())
});

const attribute = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

/** A redirect, as a page that goes there itself. A browser carries the page's fragment over when the redirect names none, so this does too: the page is at the address it was sent to, fragment and all, and an app may hand a credential over in one. */
const hop = (to: string, response: Response): Fulfilment => ({
  status: 200,
  headers: {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    ...cookiesOf(response)
  },
  body: `<!doctype html><meta http-equiv="refresh" content="0;url=${attribute(to)}"><script>const to = new URL(${JSON.stringify(to)}); to.hash ||= location.hash; location.replace(to)</script>`
});

/** The site an address is part of, as a browser compares them for `Sec-Fetch-Site`: its scheme and its last two labels, since the sandbox's `.test` and `.internal` aren't public suffixes. An IP address is a site of its own. */
const siteOf = ({ protocol, hostname }: URL): string =>
  `${protocol}//${/^[\d.]+$|:/u.test(hostname) ? hostname : hostname.split(".").slice(-2).join(".")}`;

/** `Sec-Fetch-Dest` for each kind of request a page makes that isn't a navigation. */
const DESTINATIONS: Readonly<Record<string, string>> = {
  font: "font",
  image: "image",
  manifest: "manifest",
  script: "script",
  stylesheet: "style",
  texttrack: "track"
};

/**
 * The fetch metadata a browser sends with a request, which Chromium adds only after Playwright has handed the request over, so a routed request has none. A server that checks it refuses the request without it: the reference PDS's sign-in page does. What the request already says is kept.
 *
 * Playwright can't say which mode a page's `fetch` asked for, so one to the page's own origin is taken to be `same-origin`, the mode the reference PDS's page asks for and the strictest a server can expect of it.
 */
const fetchMetadata = (
  request: PageRequest,
  headers: Readonly<Record<string, string>>
): Record<string, string> => {
  const target = new URL(request.url());
  const from = headers["origin"] ?? headers["referer"];
  const site =
    from === undefined
      ? // Nothing started it but the browser, as `page.goto` does.
        "none"
      : from === "null"
        ? "cross-site"
        : new URL(from).origin === target.origin
          ? "same-origin"
          : siteOf(new URL(from)) === siteOf(target)
            ? "same-site"
            : "cross-site";
  const navigation = request.isNavigationRequest();
  const type = request.resourceType();
  const mode = navigation
    ? "navigate"
    : type === "fetch" || type === "xhr" || type === "eventsource"
      ? site === "same-origin"
        ? "same-origin"
        : "cors"
      : "no-cors";
  const dest = navigation
    ? request.frame().parentFrame() === null
      ? "document"
      : "iframe"
    : (DESTINATIONS[type] ?? "empty");

  return {
    "sec-fetch-site": site,
    "sec-fetch-mode": mode,
    "sec-fetch-dest": dest,
    ...headers
  };
};

/** Follow a redirect chain as a browser does: 307 and 308 keep the method and body, the rest become a GET, and credentials stay with the origin they were sent to. Terrarium answers what it owns; the rest goes to the network, or is refused when `unowned` says so, as it would be had the page asked for it there itself. */
const follow = async (
  first: Request,
  firstResponse: Response,
  terrarium: Terrarium,
  unowned: Unowned
): Promise<Response> => {
  let request = first;
  let response = firstResponse;

  for (let hops = 0; hops < MAX_REDIRECTS; hops++) {
    const location = REDIRECTS.has(response.status)
      ? response.headers.get("location")
      : null;

    if (location === null) {
      return response;
    }

    const keep = response.status === 307 || response.status === 308;
    // oxlint-disable-next-line eslint/no-await-in-loop -- each hop follows the response before it.
    const body = keep ? await request.clone().arrayBuffer() : undefined;

    const to = new URL(location, request.url);

    request = new Request(to, {
      method: keep ? request.method : "GET",
      headers: redirectedHeaders(request.headers, request.url, to),
      redirect: "manual",
      ...(body !== undefined && body.byteLength > 0 && { body })
    });
    const following = request;

    // oxlint-disable-next-line eslint/no-await-in-loop -- each hop follows the response before it.
    response = await (terrarium.owns(following.url)
      ? terrarium.fetch(following, { from: FROM })
      : observe(terrarium.events, following, FROM, async (trace) => {
          if (unowned === "refuse" && !isLoopback(to.hostname)) {
            trace.to = "refused";

            return new Response(refuse(to), { status: 502 });
          }

          trace.to = "network";

          return fetch(following);
        }));
  }

  return response;
};

export interface RouteOptions {
  /** What to do with a request the page makes to an address Terrarium doesn't own, other than this machine's: let it through (the default), or refuse it, a 502 for a request and a closed socket for a WebSocket. */
  readonly unowned?: Unowned;
}

/** What `route` gives back: how to take its routes and listeners away again, so the context's pages go where they were going and nothing they do reaches the sandbox's log. */
export interface Routed extends AsyncDisposable {
  /** Take them away, as the end of an `await using` scope does. Again waits on the first. */
  unroute(): Promise<void>;
}

export const route = async (
  target: BrowserContext | Page,
  terrarium: Terrarium,
  { unowned = "network" }: RouteOptions = {}
): Promise<Routed> => {
  // What's added, taken away again last first: on `unroute`, or here if adding the rest fails.
  await using routes = new AsyncDisposableStack();
  /** Whether the routes are still in place. Playwright can't take a WebSocket route away, so once the rest are gone, these hand each socket on to where it was going, as if they weren't there. */
  let routed = true;
  const ours = (url: URL): boolean => terrarium.owns(url);
  /** Once everything is added: taking it away is the caller's. */
  const added = (): Routed => {
    const owned = routes.move();
    const unroute = once(async () => {
      routed = false;
      await owned.disposeAsync();
    });

    return { unroute, [Symbol.asyncDispose]: unroute };
  };
  const answer = async (intercepted: Route): Promise<void> => {
    const request = intercepted.request();
    const body = request.postDataBuffer();
    const headers = Object.entries(
      fetchMetadata(request, await request.allHeaders())
    ).filter(
      // HTTP/2 pseudo-headers aren't headers a Request can carry.
      ([name]) => !name.startsWith(":")
    );
    const first = new Request(request.url(), {
      method: request.method(),
      headers,
      redirect: "manual",
      ...(body !== null && body.length > 0 && { body })
    });
    // A copy goes to Terrarium, so a 307 can send the body again.
    const response = await terrarium.fetch(first.clone(), { from: FROM });
    const location = REDIRECTS.has(response.status)
      ? response.headers.get("location")
      : null;

    if (location === null) {
      await intercepted.fulfill(await fulfilment(response));

      return;
    }

    if (request.isNavigationRequest()) {
      // Chromium won't route the request that follows a redirect Playwright fulfilled; it goes straight to DNS. So the page goes there itself, making a request that is routed, and the redirect's cookies are kept.
      await intercepted.fulfill(
        hop(new URL(location, request.url()).href, response)
      );

      return;
    }

    // `fetch` and XHR follow redirects inside the browser, out of reach of the same problem: follow them here, as the browser would.
    await intercepted.fulfill(
      await fulfilment(await follow(first, response, terrarium, unowned))
    );
  };

  await target.route(ours, answer);
  routes.defer(async () => target.unroute(ours, answer));
  await target.routeWebSocket(
    (url) => JETSTREAM_HOSTS.has(url.hostname),
    (socket) => {
      if (!routed) {
        socket.connectToServer();

        return;
      }

      const connection = accept(terrarium.jetstream, new URL(socket.url()), {
        send(frame) {
          socket.send(frame);
        },
        close(code, reason) {
          void socket.close({ code, reason });
        }
      });

      if (!connection) {
        void socket.close({
          code: 1008,
          reason: `Jetstream subscribes at ${SUBSCRIBE} or ${SUBSCRIBE_EVENTS}.`
        });

        return;
      }

      socket.onMessage(() => {
        connection.receive();
      });
      socket.onClose(() => {
        connection.close();
      });
    }
  );

  if (unowned === "refuse") {
    const outside = (url: URL): boolean =>
      !terrarium.owns(url) && !isLoopback(url.hostname);

    /** A refusal, in the event log: the page may swallow it. */
    const refused = (method: string, url: string): void => {
      const { origin, pathname } = new URL(url);

      terrarium.events.record({
        kind: "request",
        from: FROM,
        to: "refused",
        failed: true,
        data: { method, url: `${origin}${pathname}`, status: 502, ms: 0 }
      });
    };

    const refusing = async (intercepted: Route): Promise<void> => {
      refused(intercepted.request().method(), intercepted.request().url());
      await intercepted.fulfill({
        status: 502,
        body: refuse(intercepted.request().url())
      });
    };

    await target.route(outside, refusing);
    routes.defer(async () => target.unroute(outside, refusing));
    await target.routeWebSocket(outside, async (socket) => {
      if (!routed) {
        socket.connectToServer();

        return;
      }

      refused("GET", socket.url());
      refuse(socket.url());
      await socket.close({ code: 1008, reason: "Refused by Terrarium" });
    });

    return added();
  }

  /** A request the page let out to the network, in the event log, since nothing else would say so. Heard as the page's own events, so the page's requests are left as they were. */
  const leftOut = async (
    request: PageRequest,
    failure?: string
  ): Promise<void> => {
    const url = new URL(request.url());

    if (
      !url.protocol.startsWith("http") ||
      terrarium.owns(url) ||
      isLoopback(url.hostname)
    ) {
      return;
    }

    try {
      const status =
        failure === undefined
          ? (await request.response())?.status()
          : undefined;
      const { startTime, responseStart } = request.timing();

      terrarium.events.record({
        kind: "request",
        time: startTime,
        from: FROM,
        to: "network",
        ...((status === undefined || status >= 400) && { failed: true }),
        data: {
          method: request.method(),
          url: `${url.origin}${url.pathname}`,
          ...(status !== undefined && { status }),
          ms: Math.max(responseStart, 0),
          ...(failure !== undefined && { error: { message: failure } })
        }
      });
    } catch {
      // The page went before its answer could be read: there's nothing to say of it.
    }
  };
  const finished = (request: PageRequest): void => {
    void leftOut(request);
  };
  const failed = (request: PageRequest): void => {
    void leftOut(request, request.failure()?.errorText ?? "failed");
  };

  // The same on either, but each has its own overloads of `on` and `off`, which TypeScript can't call on the two together.
  if ("pages" in target) {
    target.on("requestfinished", finished);
    target.on("requestfailed", failed);
    routes.defer(() => {
      target.off("requestfinished", finished);
      target.off("requestfailed", failed);
    });
  } else {
    target.on("requestfinished", finished);
    target.on("requestfailed", failed);
    routes.defer(() => {
      target.off("requestfinished", finished);
      target.off("requestfailed", failed);
    });
  }

  return added();
};

/**
 * What to launch a Playwright Chromium with for a sandbox in another process, such as the one the Vite plugin or `terrarium start` runs, which `route` can't reach, given its control API: the sandbox's proxy for browsers, and trust in the certificates the proxy makes, as `terrarium browser` starts a browser. Its pages then reach the sandbox at the network's addresses, apps at `.internal` hosts included, and everything else through the proxy untouched.
 *
 *     const browser = await chromium.launch(await launchOptions("http://127.0.0.1:2580"));
 *
 * Chromium trusts the certificates only in a profile of its own, which `launch` and `launchPersistentContext` both give it.
 */
export const launchOptions = async (
  control: string
): Promise<{ args: string[] }> => {
  const { proxy, spki } = await proxyOf(control);

  return { args: chromeFlags(proxy, spki) };
};

/** The box a PDS's consent page makes a person tick before it grants the broadest permissions, since the spaces beta: on Cirrus, any `space:` scope with `authority=*`, and `identity:*`; on the reference PDS, `space:*?authority=*`. Both word it "I understand this app can …". */
const ACKNOWLEDGEMENT = /^I understand this app can/u;

/** Tick each acknowledgement the page asks for, as the person approving the app would. */
const acknowledge = async (page: Page): Promise<void> => {
  for (const box of await page
    .getByRole("checkbox", { name: ACKNOWLEDGEMENT })
    .all()) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one page, one box after another, as a person ticks them.
    await box.check();
  }
};

/**
 * Sign an account in on its PDS's own page, as a person would, once the app under test has sent the page there: on Cirrus, the password, then Allow; on the reference PDS, the password and Sign in, then Authorize. Where the page makes the person acknowledge a broad grant first, it ticks that too: it approves whatever the app asks, so a test that means to check the warning reads the page before calling this. Resolves when the PDS has sent the page back to the app. The account is as the sandbox gives it, in this process or from its control API's `GET /accounts/:name`. When the PDS won't let it through, it throws with what the page says, rather than leaving a test to time out on a page that never moves.
 *
 *     await page.getByRole("button", { name: "Sign in" }).click();
 *     await signIn(page, alice);
 *     await expect(page.getByText("Signed in as alice.test")).toBeVisible();
 */
export const signIn = async (page: Page, account: Account): Promise<void> => {
  const onPds = (url: URL): boolean => url.origin === account.endpoint;

  await page.waitForURL(
    (url) => onPds(url) && url.pathname === "/oauth/authorize"
  );

  const leaves = async (): Promise<undefined> => {
    await page.waitForURL((url) => !onPds(url));

    return undefined;
  };
  /** What happens next: the PDS sends the page back to the app (undefined), or shows `stays`. Only one of them happens: the other gives up when the page goes, unheard. */
  const next = async (stays: Locator): Promise<Locator | undefined> => {
    const shows = async (): Promise<Locator> => {
      await stays.first().waitFor();

      return stays;
    };

    try {
      return await Promise.any([leaves(), shows()]);
    } catch (error) {
      throw new Error(
        `${account.handle}'s PDS kept the page, without saying why.`,
        { cause: error }
      );
    }
  };
  const refusedTheSignIn = async (said: Locator): Promise<Error> =>
    new Error(
      `${account.handle}'s PDS refused the sign-in: ${await said.first().innerText()}`
    );
  /** An authorization the PDS refused outright (an unknown client, a redirect the client doesn't list) gets a page with no form. */
  const refusedTheAuthorization = async (): Promise<Error> =>
    new Error(
      `${account.handle}'s PDS refused the authorization: ${await page.locator("body").innerText()}`
    );

  if (account.engine === "reference") {
    const password = page.getByLabel("Password", { exact: true });
    const authorize = page.getByRole("button", { name: "Authorize" });
    const alert = page.getByRole("alert");

    // Its page is drawn by its script into #root after the load event, its form or its refusal alike: until then it says nothing, and an empty page is no refusal. A browser slow to draw, as under a full test suite's load, is still drawing here.
    await page.locator("#root:empty").waitFor({ state: "detached" });

    if ((await password.or(authorize).count()) === 0) {
      throw await refusedTheAuthorization();
    }

    // A device it already knows the account on goes straight to consent.
    if ((await password.count()) > 0) {
      const identifier = page.getByLabel("Username or Email");

      // Filled in already when the app named the account.
      if ((await identifier.inputValue()) === "") {
        await identifier.fill(account.handle);
      }

      await password.fill(account.password);
      await page.getByRole("button", { name: "Sign in" }).click();

      // An app it has already authorized is sent back without asking again.
      if ((await next(authorize.or(alert))) === undefined) {
        return;
      }

      if (await alert.isVisible()) {
        throw await refusedTheSignIn(alert);
      }
    }

    await acknowledge(page);
    await authorize.click();

    if ((await next(alert)) !== undefined) {
      throw await refusedTheSignIn(alert);
    }

    return;
  }

  const allow = page.getByRole("button", { name: "Allow" });

  if ((await allow.count()) === 0) {
    throw await refusedTheAuthorization();
  }

  if (await allow.isDisabled()) {
    throw new Error(
      `${account.handle}'s PDS can't show everything the app asks for: ${await page.locator(".permissions-warning").innerText()}`
    );
  }

  await page.getByPlaceholder("Password").fill(account.password);
  await acknowledge(page);

  await allow.click();

  const refusal = page.locator(".error-message");

  if ((await next(refusal)) !== undefined) {
    throw await refusedTheSignIn(refusal);
  }
};

/**
 * Approve an app's sign-in as a group, as a member does, once the app under test has sent the page to the group's host: on the host's console at `https://groups.internal` (or the console of the host the group's `endpoint` names, in a sandbox with more than one), the member signs in as themselves first if they haven't in this browser (their handle, then their own PDS's page, as `signIn` does it), then signs the app in as the group with what their roles allow. Resolves when the host has sent the page back to the app. When the member can't sign it in as that group, it throws with what the page says.
 *
 *     await page.getByRole("button", { name: "Sign in as a group" }).click();
 *     await signInAsGroup(page, bob, club);
 */
export const signInAsGroup = async (
  page: Page,
  member: Account,
  group: Pick<Group, "did" | "handle"> & Partial<Pick<Group, "endpoint">>
): Promise<void> => {
  const consoleHost =
    group.endpoint === undefined
      ? groupHostNames(DEFAULT_GROUP_HOST).console
      : consoleOf(group.endpoint);
  /** Whether the page is on the group's host's console. */
  const onConsole = (url: URL): boolean => url.hostname === consoleHost;
  /** The approval page, once its script is running: its sign-in dialog and its way back to the app need it. */
  const approval = async (): Promise<void> => {
    await page.waitForURL(
      (url) => onConsole(url) && url.pathname === "/authorize"
    );
    await page.locator("html[data-hydrated]").waitFor({ state: "attached" });
  };

  await approval();

  const asGroup = page
    .locator("form")
    .filter({ has: page.locator(`input[name="group"][value="${group.did}"]`) })
    // Its own button, not the Decline beside it, which posts the form elsewhere.
    .locator('button[type="submit"]:not([formaction])');
  const signedOut = page
    .getByRole("main")
    .getByRole("button", { name: "Sign in" });

  if ((await signedOut.count()) > 0 && (await asGroup.count()) === 0) {
    await signedOut.first().click();

    const handle = page
      .getByRole("dialog", { name: "Sign in with your Atmosphere account" })
      .getByRole("combobox", { name: "Handle" });

    await handle.fill(member.handle);
    await handle.press("Enter");
    await signIn(page, member);
    await approval();
  }

  if ((await asGroup.count()) === 0) {
    throw new Error(
      `${member.handle} can't sign the app in as ${group.handle}: ${await page.getByRole("main").innerText()}`
    );
  }

  await asGroup.click();

  try {
    await page.waitForURL((url) => !onConsole(url));
  } catch (error) {
    throw new Error(
      `The group host kept the page at ${page.url()} instead of sending it back to the app: ${await page.locator("body").innerText()}`,
      { cause: error }
    );
  }
};
