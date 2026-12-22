import {
  dohLexicon,
  isHandleLookup,
  isLoopback,
  isSandboxAddress,
  PROXY_UNOWNED_HEADER,
  PROXY_URL_HEADER,
  refuse,
  type Unowned
} from "./hosts";
import { redirectedHeaders } from "./redirect";

/**
 * Terrarium inside a Worker, while it's being developed: `enter` points the Worker's own `fetch` at a running sandbox, as `@saeris/terrarium/register` points a Node process's. A Worker makes its requests from `workerd`, where nothing that patches Node reaches, and a dev server such as `@cloudflare/vite-plugin`'s gives no way to Miniflare's `outboundService`, so the Worker asks the sandbox itself: what it sends to the sandbox's addresses goes to the sandbox's control API, and everything else where it always did, or, with `unowned: "refuse"`, fails unless it's to this machine.
 *
 *     import { enter } from "@saeris/terrarium/worker";
 *
 *     enter({ control: "http://127.0.0.1:2580" });
 *
 * Before anything that might keep hold of `fetch`: first in the Worker's entry. The Vite plugin (`@saeris/terrarium/vite`) does that for a Worker `@cloudflare/vite-plugin` runs. Never in a deployed Worker, which has no sandbox to ask.
 *
 * Only `fetch`: a WebSocket the Worker opens, to Jetstream or anywhere else, goes where it was going.
 */

export interface EnterOptions {
  /** The sandbox's control API, such as `http://127.0.0.1:2580`. */
  readonly control: string;
  /** What a request to an address the sandbox doesn't own does: reach the network (the default), or be refused with a 502. */
  readonly unowned?: Unowned;
}

/** As many redirects as `fetch` follows before it gives up. */
const MAX_REDIRECTS = 20;

const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** Where a redirect the sandbox answered `request` with sends it, as `fetch` would ask for it: a 303, and a POST answered with a 301 or 302, is asked for again with GET and no body, and one that changes origin without its credentials. */
const redirected = (
  request: Request,
  answer: Response,
  location: string,
  body: ArrayBuffer | undefined
): Request => {
  const reads =
    answer.status === 303
      ? request.method !== "HEAD"
      : [301, 302].includes(answer.status) && request.method === "POST";
  const to = new URL(location, request.url);
  const headers = redirectedHeaders(request.headers, request.url, to);

  if (reads) {
    for (const name of ["content-length", "content-type"]) {
      headers.delete(name);
    }
  }

  return new Request(to, {
    method: reads ? "GET" : request.method,
    headers,
    redirect: request.redirect,
    ...(!reads && body !== undefined && { body })
  });
};

/** Stop asking the sandbox: the Worker's requests go where they were going again. */
export type Leave = () => void;

export const enter = ({
  control,
  unowned = "network"
}: EnterOptions): Leave => {
  const network = globalThis.fetch;
  const sandbox = new URL(control);
  /** Anywhere but the sandbox and this machine. The sandbox may be on another machine on the LAN, so its own host isn't outside. */
  const outside = (url: URL): boolean =>
    !isSandboxAddress(url) &&
    !isLoopback(url.hostname) &&
    url.hostname !== sandbox.hostname;

  /** The sandbox's answer for `url`, which may be that the address isn't its own. */
  const ask = async (
    url: string,
    method: string,
    headers: Headers,
    body: ArrayBuffer | undefined
  ): Promise<Response> => {
    const forwarded = new Headers(headers);

    forwarded.set(PROXY_URL_HEADER, url);

    try {
      return await network(`${control}/_proxy`, {
        method,
        headers: forwarded,
        redirect: "manual",
        ...(body !== undefined && { body })
      });
    } catch (error) {
      // "fetch failed" alone says neither where nor why. As an XRPC error, whatever made the request can pass the message on.
      return Response.json(
        {
          error: "UpstreamFailure",
          message: `Terrarium couldn't reach the sandbox at ${control} for ${url} (${error instanceof Error ? error.message : String(error)}).`
        },
        { status: 502 }
      );
    }
  };

  const route = async (request: Request, hops: number): Promise<Response> => {
    const url = new URL(request.url);
    const body =
      request.method === "GET" || request.method === "HEAD"
        ? undefined
        : await request.clone().arrayBuffer();

    const owned = isSandboxAddress(url);

    // One of the sandbox's addresses, answered by the sandbox, its redirects followed as the request asked. Each hop is routed again, since a redirect may leave the sandbox. So may one from this machine, which `fetch` would follow out by itself, so when nothing may leave, its redirects are followed here too.
    if (owned || (unowned === "refuse" && !outside(url))) {
      const answer = await (owned
        ? ask(request.url, request.method, request.headers, body)
        : network(new Request(request, { redirect: "manual" })));
      const location = answer.headers.get("location");

      if (
        !REDIRECTS.has(answer.status) ||
        location === null ||
        request.redirect === "manual"
      ) {
        return answer;
      }

      if (request.redirect === "error") {
        throw new TypeError(
          `${request.url} redirected, which the request refuses.`
        );
      }

      if (hops >= MAX_REDIRECTS) {
        throw new TypeError(
          `${request.url} redirected more than ${String(MAX_REDIRECTS)} times.`
        );
      }

      return route(redirected(request, answer, location, body), hops + 1);
    }

    // A handle lookup at a real domain is the sandbox's only if one of its accounts holds that handle, and a lexicon lookup only if one of them publishes that domain's lexicons, which only the sandbox knows: ask it, and send the lookup on where it was going when the answer is no.
    if (
      (isHandleLookup(url) || dohLexicon(url) !== undefined) &&
      outside(url)
    ) {
      const answer = await ask(
        request.url,
        request.method,
        request.headers,
        body
      );

      if (!answer.headers.has(PROXY_UNOWNED_HEADER)) {
        return answer;
      }
    }

    return unowned === "refuse"
      ? new Response(refuse(request.url), { status: 502 })
      : network(request);
  };

  const asking: typeof fetch = async (input, init) =>
    route(new Request(input, init), 0);

  globalThis.fetch = asking;

  return () => {
    // Only if nothing has replaced it since.
    if (globalThis.fetch === asking) {
      globalThis.fetch = network;
    }
  };
};
