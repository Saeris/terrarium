import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { startServer, type Server } from "../server";
import type { Account } from "../terrarium";
import { PROCESS_HOOK_MS } from "./hooks";
import { sandboxPorts } from "./ports";

/**
 * A Worker under a dev server makes its requests from `workerd`, where nothing that patches Node reaches, and the dev server gives no way to Miniflare's outbound network. So `./worker` has the Worker ask the sandbox itself. It has to do what the interceptor for Node does, or an app would behave one way in `vite dev` and another in its tests: read the sandbox at the network's own addresses, leave this machine's alone, follow a redirect as `fetch` does, and refuse what would leave the sandbox when asked to. And it has to load in `workerd` at all, which is why these run in one.
 */

const NOTE = "dev.terrarium.test.note";

/** A Worker that knows nothing about Terrarium but the one line at its top, which the Vite plugin writes for a Worker under `@cloudflare/vite-plugin`. */
const app = (control: string, unowned: string): string => `
import { enter } from "./terrarium-worker.mjs";

enter({ control: ${JSON.stringify(control)}, unowned: ${JSON.stringify(unowned)} });

export default {
  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/note") {
      const did = url.searchParams.get("did");
      const document = await (await fetch("https://plc.directory/" + did)).json();
      const pds = document.service[0].serviceEndpoint;
      const record = await (await fetch(pds + "/xrpc/com.atproto.repo.getRecord?repo=" + did + "&collection=${NOTE}&rkey=hello")).json();

      return Response.json({ pds, text: record.value.text });
    }

    // Whatever the test asks for, as the Worker's own request.
    const { to, ...init } = await request.json();
    const answer = await fetch(to, init);

    return Response.json({
      status: answer.status,
      location: answer.headers.get("location"),
      text: await answer.text()
    });
  }
};
`;

interface Answer {
  status: number;
  location: string | null;
  text: string;
}

/** What the Worker gets when it makes the request the test names. */
const ask = async (
  from: Miniflare,
  to: string,
  init: RequestInit = {}
): Promise<Answer> =>
  (await (
    await from.dispatchFetch("http://worker/", {
      method: "POST",
      body: JSON.stringify({ to, ...init })
    })
  ).json()) as Answer;

describe("a Worker pointed at the sandbox", () => {
  let server: Server;
  let alice: Account;
  /** A server on this machine, as another app being developed here is. */
  let local: HttpServer;
  let localUrl: string;
  let worker: Miniflare;
  let refusing: Miniflare;

  beforeAll(async () => {
    server = await startServer(await sandboxPorts());
    alice = await server.terrarium.createAccount({ name: "alice" });
    await server.terrarium.seed("alice", [
      { collection: NOTE, rkey: "hello", record: { text: "from the sandbox" } }
    ]);

    local = createServer((request, response) => {
      const { method = "GET", url = "/" } = request;

      // A sign-in's shape: a form posted, answered with where to go next, inside the sandbox.
      if (url === "/start") {
        response
          .writeHead(method === "POST" ? 303 : 302, {
            location: "https://hop.internal/landed"
          })
          .end();
      } else if (url.startsWith("/to?")) {
        response
          .writeHead(302, { location: decodeURIComponent(url.slice(4)) })
          .end();
      } else if (url === "/credentials") {
        const { authorization, cookie } = request.headers;

        response.end(
          JSON.stringify({
            authorization,
            cookie,
            proxy: request.headers["proxy-authorization"]
          })
        );
      } else {
        response.end(`${method} ${url}`);
      }
    });
    await new Promise<void>((resolve) => {
      local.listen(0, "127.0.0.1", resolve);
    });
    localUrl = `http://127.0.0.1:${String((local.address() as AddressInfo).port)}`;
    await server.apps.add({ host: "hop.internal", url: localUrl });
    await server.apps.add({ host: "other.internal", url: localUrl });

    // The module as a Worker loads it: bundled, with nothing of Node's to resolve.
    const built = await build({
      configFile: false,
      logLevel: "silent",
      build: {
        write: false,
        minify: false,
        lib: {
          entry: join(import.meta.dirname, "../worker.ts"),
          formats: ["es"],
          fileName: "terrarium-worker"
        }
      }
    });
    const [bundle] = Array.isArray(built) ? built : [built];
    const contents =
      bundle !== undefined && "output" in bundle ? bundle.output[0].code : "";
    const under = (unowned: string): Miniflare =>
      new Miniflare(
        convertV4MiniflareOptions({
          compatibilityDate: "2025-12-02",
          modules: [
            {
              type: "ESModule",
              path: "app.mjs",
              contents: app(server.url, unowned)
            },
            { type: "ESModule", path: "terrarium-worker.mjs", contents }
          ]
        })
      );

    worker = under("network");
    refusing = under("refuse");
    await Promise.all([worker.ready, refusing.ready]);
  }, PROCESS_HOOK_MS);

  afterAll(async () => {
    await Promise.all([worker.dispose(), refusing.dispose()]);
    await new Promise((resolve) => {
      local.close(resolve);
    });
    await server.close();
  }, PROCESS_HOOK_MS);

  it("reads the sandbox at the network's own addresses, as an app that knows nothing of it does", async () => {
    const response = await worker.dispatchFetch(
      `http://worker/note?did=${alice.did}`
    );

    await expect(response.json()).resolves.toEqual({
      pds: alice.endpoint,
      text: "from the sandbox"
    });
  });

  it("leaves a request to this machine alone, where the app's other services are", async () => {
    await expect(ask(refusing, `${localUrl}/beside`)).resolves.toMatchObject({
      status: 200,
      text: "GET /beside"
    });
  });

  it("follows a redirect inside the sandbox as fetch does, or hands it over when asked to", async () => {
    // Followed, which is what a client that reads the page it lands on needs.
    await expect(
      ask(worker, "https://hop.internal/start")
    ).resolves.toMatchObject({ status: 200, text: "GET /landed" });
    // A form's answer is read with GET, as a browser and `fetch` both do.
    await expect(
      ask(worker, "https://hop.internal/start", { method: "POST", body: "a=1" })
    ).resolves.toMatchObject({ status: 200, text: "GET /landed" });
    // Handed over, which is what an OAuth client that walks each step of a sign-in needs.
    await expect(
      ask(worker, "https://hop.internal/start", { redirect: "manual" })
    ).resolves.toMatchObject({
      status: 302,
      location: "https://hop.internal/landed"
    });
  });

  it("refuses what would leave the sandbox, when it's told nothing may", async () => {
    await expect(ask(refusing, "https://example.com/")).resolves.toMatchObject({
      status: 502,
      text: "Terrarium refused a request to https://example.com, which it doesn't own."
    });
  });

  // What the Worker sends one server isn't the next one's to have: a redirect would otherwise hand an account's token to wherever it points.
  it("keeps credentials through a redirect on one origin, and drops them on the way to another", async () => {
    const headers = {
      authorization: "Bearer secret",
      cookie: "session=secret",
      "proxy-authorization": "Basic secret"
    };
    const landing = async (origin: string): Promise<unknown> =>
      JSON.parse(
        (
          await ask(
            worker,
            `https://hop.internal/to?${encodeURIComponent(`${origin}/credentials`)}`,
            { headers }
          )
        ).text
      );

    await expect(landing("https://hop.internal")).resolves.toEqual({
      authorization: "Bearer secret",
      cookie: "session=secret",
      proxy: "Basic secret"
    });
    // Another of the sandbox's own hosts is another origin too.
    await expect(landing("https://other.internal")).resolves.toEqual({});
  });

  // A server on this machine is let through, but where it redirects to may not be.
  it.for(["the sandbox", "this machine"])(
    "refuses to follow a redirect out from %s, when it's told nothing may leave",
    async (from) => {
      const origin = from === "the sandbox" ? "https://hop.internal" : localUrl;

      await expect(
        ask(
          refusing,
          `${origin}/to?${encodeURIComponent("https://leak.invalid/out")}`
        )
      ).resolves.toMatchObject({
        status: 502,
        text: "Terrarium refused a request to https://leak.invalid, which it doesn't own."
      });
    }
  );

  it("still follows a redirect on this machine when it's told nothing may leave", async () => {
    await expect(
      ask(refusing, `${localUrl}/to?${encodeURIComponent("/landed")}`)
    ).resolves.toMatchObject({ status: 200, text: "GET /landed" });
    await expect(
      ask(refusing, `${localUrl}/to?${encodeURIComponent("/landed")}`, {
        redirect: "manual"
      })
    ).resolves.toMatchObject({ status: 302, location: "/landed" });
  });
});
