import { readFile, rename, writeFile } from "node:fs/promises";
import * as v from "valibot";
import { isSandboxHost } from "./hosts";
import type { Terrarium } from "./terrarium";

/**
 * Apps running somewhere else on the LAN, such as a hackathon team's dev server on their own laptop, put inside the sandbox at a `.internal` host: every PDS reaches the app there, for its OAuth client metadata, its did:web document as a space's managing app, or a syncer's webhooks, and so does a browser using the sandbox's proxy. Each request is sent on to the app's own address, saying in `x-forwarded-host` and `x-forwarded-proto` what it was addressed to.
 */

export interface App {
  /** Where the sandbox puts it, such as `myapp.internal`. */
  readonly host: string;
  /** Where it really runs, such as `http://192.168.1.20:5173`. */
  readonly url: string;
}

export interface Apps {
  list(): readonly App[];
  /** Put an app in, or move it: `{ host, url }`, checked. */
  add(app: unknown): Promise<App>;
  remove(host: string): Promise<boolean>;
}

const appSchema = v.object({
  host: v.pipe(
    v.string(),
    v.toLowerCase(),
    v.check(
      isSandboxHost,
      "An app goes at a .internal host (or .test), which can't exist outside the sandbox."
    )
  ),
  url: v.pipe(
    v.string(),
    v.url(),
    v.check(
      (url) => ["http:", "https:"].includes(new URL(url).protocol),
      "An app's address is http:// or https://."
    ),
    v.transform((url) => new URL(url).origin)
  )
});

export const parseApp = (input: unknown): App => v.parse(appSchema, input);

/** Headers that describe one hop, not the request. */
const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
  "host"
];

/** Send a request addressed to the app's sandbox host on to where it runs. */
const forwardTo =
  (origin: string) =>
  async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const headers = new Headers(request.headers);

    for (const name of HOP_BY_HOP) {
      headers.delete(name);
    }

    headers.set("x-forwarded-host", url.host);
    headers.set("x-forwarded-proto", url.protocol.replace(/:$/u, ""));

    const body =
      request.method === "GET" || request.method === "HEAD"
        ? undefined
        : await request.arrayBuffer();

    try {
      const response = await fetch(
        new URL(`${url.pathname}${url.search}`, origin),
        {
          method: request.method,
          headers,
          redirect: "manual",
          ...(body !== undefined && { body })
        }
      );
      // fetch has already decoded the body, so it no longer matches these.
      const answer = new Headers(response.headers);

      answer.delete("content-encoding");
      answer.delete("content-length");

      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: answer
      });
    } catch (error) {
      return new Response(
        `${url.host} is at ${origin}, which didn't answer (${String(error)}).`,
        { status: 502 }
      );
    }
  };

export const createApps = async (
  terrarium: Terrarium,
  { file }: { readonly file?: string | undefined } = {}
): Promise<Apps> => {
  const mounted = new Map<string, { app: App; unmount: () => void }>();

  const save = async (): Promise<void> => {
    if (file === undefined) {
      return;
    }

    await writeFile(
      `${file}.tmp`,
      JSON.stringify(
        [...mounted.values()].map(({ app }) => app),
        null,
        2
      )
    );
    await rename(`${file}.tmp`, file);
  };

  const put = (app: App): void => {
    mounted.get(app.host)?.unmount();
    mounted.set(app.host, {
      app,
      unmount: terrarium.mount(app.host, forwardTo(app.url))
    });
  };

  if (file !== undefined) {
    const saved = await readFile(file, "utf8").catch(() => undefined);

    for (const app of saved === undefined
      ? []
      : v.parse(v.array(appSchema), JSON.parse(saved))) {
      put(app);
    }
  }

  return {
    list: () => [...mounted.values()].map(({ app }) => app),
    async add(input) {
      const app = parseApp(input);

      put(app);
      await save();

      return app;
    },
    async remove(host) {
      const found = mounted.get(host.toLowerCase());

      if (!found) {
        return false;
      }

      found.unmount();
      mounted.delete(found.app.host);
      await save();

      return true;
    }
  };
};
