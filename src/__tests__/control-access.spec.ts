import { once } from "node:events";
import { createServer, request, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { control } from "../control";
import { startServer, type Server } from "../server";
import { PROCESS_HOOK_MS } from "./hooks";
import { sandboxPorts } from "./ports";

/**
 * The control API has no password, and hands out every account's: being on this machine is what lets a client in. A web page open in a browser on this machine is on it too, whoever wrote the page, so what a page's requests can't help saying of themselves is what keeps it out: the name it reached the API by, the origin it's from, and the type of a body it can send without asking first.
 */

interface Answer {
  readonly status: number;
  readonly headers: NodeJS.Dict<string | string[]>;
  readonly body: string;
}

describe("the control API", () => {
  let server: Server;
  /** Another server on this machine, such as any project's dev server, with a page of its own. */
  let elsewhere: HttpServer;
  let page: string;
  let browser: Browser;

  /** Over `node:http`, which sends the `Host` it's told to, as `fetch` doesn't. */
  const ask = async (
    path: string,
    headers: Record<string, string> = {},
    method = "GET",
    body?: string
  ): Promise<Answer> =>
    new Promise((resolve, reject) => {
      request(`${server.url}${path}`, { method, headers }, (incoming) => {
        let received = "";

        incoming.on("data", (chunk: Buffer) => {
          received += chunk.toString("utf8");
        });
        incoming.on("end", () => {
          resolve({
            status: incoming.statusCode ?? 0,
            headers: incoming.headers,
            body: received
          });
        });
      })
        .on("error", reject)
        .end(body);
    });
  const names = (): string[] =>
    server.terrarium.accounts().map(({ name }) => name);

  beforeAll(async () => {
    server = await startServer(await sandboxPorts());
    await server.terrarium.createAccount({
      name: "alice",
      password: "a secret"
    });
    elsewhere = createServer((_, outgoing) => {
      outgoing.writeHead(200, { "content-type": "text/html" });
      outgoing.end("<!doctype html><title>Elsewhere</title>");
    });
    elsewhere.listen(0, "127.0.0.1");
    await once(elsewhere, "listening");
    page = `http://localhost:${String((elsewhere.address() as AddressInfo).port)}/`;
    browser = await chromium.launch();
  }, PROCESS_HOOK_MS);

  afterAll(async () => {
    await browser.close();
    elsewhere.close();
    await server.close();
  }, PROCESS_HOOK_MS);

  // DNS rebinding: a page's own name is made to resolve to this machine, so the browser takes the API to be the page's own server and lets it read everything. The name is the page's, which is what gives it away.
  it.each([
    "evil.example:2580",
    "evil.example",
    // Not addresses, though they start as this machine's do.
    "127.evil.example",
    "localhost.evil.example",
    "sandbox.local:2580",
    "not a host"
  ])("gives nothing to a caller that reached it as %j", async (host) => {
    for (const path of ["/accounts", "/health", "/proxy", "/_proxy"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one after another, so a failure says which path.
      const { status, body } = await ask(path, {
        host,
        "x-terrarium-url": "https://alice.terrarium.test/xrpc/_health"
      });

      expect(status).toBe(403);
      expect(body).not.toContain("a secret");
      // Whoever typed a name that ought to work is told what does.
      expect(JSON.parse(body)).toEqual({
        error: expect.stringContaining(server.url)
      });
    }
  });

  it.each([
    "127.0.0.1:2580",
    "192.168.1.20:2580",
    "[::1]:2580",
    "[fe80::1]",
    "localhost:2580",
    "LOCALHOST",
    "sandbox.localhost:2580"
  ])(
    "answers a caller that reached it as %s, which no page's name can be",
    async (host) => {
      expect((await ask("/accounts", { host })).status).toBe(200);
    }
  );

  it("answers at the name it was told to listen at, however it's written", async () => {
    // Without a socket: a name of this machine's that a test could listen at, other than `localhost`, isn't there on every machine.
    const api = control(server.terrarium, { host: "Sandbox.lan" });
    const at = async (host: string): Promise<number> =>
      (await api(new Request("http://sandbox/accounts", { headers: { host } })))
        .status;

    await expect(at("sandbox.LAN:2580")).resolves.toBe(200);
    await expect(at("evil.example:2580")).resolves.toBe(403);
  });

  it.each([
    ["another site's page", { origin: "https://evil.example" }],
    ["a page of nowhere's", { origin: "null" }],
    ["another site's navigation", { "sec-fetch-site": "cross-site" }],
    ["another port of this machine's", { "sec-fetch-site": "same-site" }]
  ])("refuses to be read or written by %s", async (_, headers) => {
    expect((await ask("/accounts", headers)).status).toBe(403);

    const written = await ask(
      "/accounts",
      { ...headers, "content-type": "application/json" },
      "POST",
      JSON.stringify({ name: "mallory" })
    );

    expect(written.status).toBe(403);
    expect(names()).toEqual(["alice"]);
  });

  it("gives another site no permission to ask, in answer to a preflight", async () => {
    for (const path of ["/accounts", "/_proxy"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one after another, so a failure says which path.
      const { status, headers } = await ask(
        path,
        {
          origin: "https://evil.example",
          "access-control-request-method": "POST",
          "access-control-request-headers": "content-type,x-terrarium-url"
        },
        "OPTIONS"
      );

      expect(status).toBe(403);
      expect(
        Object.keys(headers).filter((name) =>
          name.startsWith("access-control-")
        )
      ).toEqual([]);
    }
  });

  // The types a page may send anywhere without a preflight, and none at all.
  it.each([
    "text/plain",
    "application/x-www-form-urlencoded",
    "multipart/form-data; boundary=x",
    "text/plain; application/json",
    undefined
  ])("doesn't read a body sent as %s as JSON", async (type) => {
    const { status, body } = await ask(
      "/accounts",
      type === undefined ? {} : { "content-type": type },
      "POST",
      JSON.stringify({ name: "mallory" })
    );

    expect(status).toBe(415);
    expect(body).toContain("application/json");
    expect(names()).toEqual(["alice"]);
  });

  it("takes JSON whatever its charset, and a request with no body whatever its type", async () => {
    const marked = await ask(
      "/events/marks",
      { "content-type": "Application/JSON; charset=utf-8" },
      "POST",
      JSON.stringify({ label: "here" })
    );

    expect(marked.status).toBe(201);
    // As `curl -X POST` asks.
    expect((await ask("/jetstream/pause", {}, "POST")).status).toBe(200);
    expect((await ask("/jetstream/resume", {}, "POST")).status).toBe(200);
  });

  // What's forwarded for an app is a request to a PDS, which decides for itself what to make of where it came from and what it carries: a sign-in form is posted from its page, and an app's page asks from its own origin.
  it("hands on a page's request to a PDS as the page made it, whatever its origin and type", async () => {
    const { status } = await ask(
      "/_proxy",
      {
        origin: "https://myapp.internal",
        "sec-fetch-site": "cross-site",
        "content-type": "text/plain",
        "x-terrarium-url":
          "https://alice.terrarium.test/xrpc/com.atproto.server.describeServer"
      },
      "GET"
    );

    expect(status).toBe(200);
  });

  it("can't be driven by a page in a real browser, from another port of this machine's", async () => {
    const tab = await browser.newPage();

    await tab.goto(page);
    // As a page would try: a request it may send without asking, whose answer it can't read, and the same with the type JSON has, which it may not.
    const tried = await tab.evaluate(async (api) => {
      const post = async (
        path: string,
        type: string,
        body: string
      ): Promise<string> =>
        fetch(`${api}${path}`, {
          method: "POST",
          mode: type === "text/plain" ? "no-cors" : "cors",
          headers: { "content-type": type },
          body
        }).then(
          (response) => response.type,
          () => "blocked"
        );

      return [
        await post("/accounts", "text/plain", `{"name":"mallory"}`),
        await post("/accounts", "application/json", `{"name":"mallory"}`),
        await post("/jetstream/pause", "text/plain", ""),
        await post(
          "/apps",
          "text/plain",
          `{"host":"mallory.internal","url":"http://127.0.0.1:1"}`
        )
      ];
    }, server.url);

    expect(tried).toEqual(["opaque", "blocked", "opaque", "opaque"]);
    expect(names()).toEqual(["alice"]);
    expect(server.apps.list()).toEqual([]);
    expect(server.terrarium.jetstream.state.paused).toBe(false);

    // Playwright's own requests, which a test sets a sandbox up with, are no page's, wherever its page is.
    expect(
      (
        await tab.request.post(`${server.url}/events/marks`, {
          data: { label: "from Playwright" }
        })
      ).status()
    ).toBe(201);
    // And a person may look at it in the address bar.
    expect((await tab.goto(`${server.url}/accounts`))?.status()).toBe(200);
  });
});
