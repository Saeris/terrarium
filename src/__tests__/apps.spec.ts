import { mkdir, mkdtemp, rm } from "node:fs/promises";
import {
  createServer,
  type IncomingHttpHeaders,
  type Server as HttpServer
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createApps, type Apps } from "../apps";
import { createTerrarium, type Terrarium } from "../terrarium";

/**
 * An app running elsewhere, put inside the sandbox at a `.internal` host, is reached through the sandbox by every PDS and every browser on its proxy. The request it gets has to be the one they made: a dev server decides what to let through by what a request says of itself, and refuses a cross-site request that isn't a top-level navigation, which an OAuth callback is.
 */

describe("an app put inside the sandbox", () => {
  let terrarium: Terrarium;
  let apps: Apps;
  let app: HttpServer;
  let heard: IncomingHttpHeaders | undefined;

  beforeAll(async () => {
    terrarium = await createTerrarium();
    apps = await createApps(terrarium);
    app = createServer((incoming, outgoing) => {
      heard = incoming.headers;
      // As a framework's dev server does, such as SvelteKit's: the request's URL is built from Host, and a POST from anywhere else is refused, as is an OAuth library's sign-in.
      const self = new URL(`https://${incoming.headers.host ?? ""}`).hostname;
      const origin = incoming.headers.origin;

      if (
        incoming.method === "POST" &&
        (origin === undefined || new URL(origin).hostname !== self)
      ) {
        outgoing.writeHead(403, { "content-type": "text/plain" });
        outgoing.end(`Cross-site POST to ${self} from ${String(origin)}`);

        return;
      }

      outgoing.writeHead(200, { "content-type": "text/plain" });
      outgoing.end("signed in");
    });
    await new Promise<void>((resolve) => {
      app.listen(0, "127.0.0.1", resolve);
    });
    await apps.add({
      host: "callback.internal",
      url: `http://127.0.0.1:${String((app.address() as AddressInfo).port)}`
    });
  });

  afterAll(async () => {
    await new Promise((resolve) => {
      app.close(resolve);
    });
    await terrarium.dispose();
  });

  it("gets a navigation as a navigation, as the browser made it", async () => {
    // A PDS sending the browser back to the app's OAuth callback.
    const answer = await terrarium.fetch(
      new Request("https://callback.internal/oauth/callback?code=abc", {
        headers: {
          "sec-fetch-site": "cross-site",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
          "sec-fetch-user": "?1",
          "user-agent": "Chrome"
        }
      })
    );

    await expect(answer.text()).resolves.toBe("signed in");
    expect(heard).toMatchObject({
      "sec-fetch-site": "cross-site",
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
      "sec-fetch-user": "?1",
      "user-agent": "Chrome",
      "x-forwarded-host": "callback.internal",
      "x-forwarded-proto": "https"
    });
  });

  // A page at the app's sandbox host posting its sign-in form to the app. Given the app's own address as Host, the app took itself to be somewhere else and refused its own page.
  it("is addressed by the host it was asked for, so a framework takes the request to be its own", async () => {
    const answer = await terrarium.fetch(
      new Request("https://callback.internal/oauth/login", {
        method: "POST",
        headers: {
          origin: "https://callback.internal",
          "content-type": "application/x-www-form-urlencoded"
        },
        body: "handle=alice.test"
      })
    );

    await expect(answer.text()).resolves.toBe("signed in");
    expect(heard?.host).toBe("callback.internal");
  });

  // A PDS fetches whatever address of the sandbox's a sign-in names as its client's metadata, and passes on the headers of a request it proxies, a browser's word for where it came from among them. Any dev server put here would open its developer's editor for that, whether or not it knows of Terrarium.
  it("isn't asked to act on its developer's machine by anything but its own page, in a browser", async () => {
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- it's this test's own.
    const passed = async (from?: string, site?: string): Promise<boolean> => {
      heard = undefined;

      await terrarium.fetch(
        new Request("https://callback.internal/__open-in-editor?file=x", {
          headers: { ...(site !== undefined && { "sec-fetch-site": site }) }
        }),
        from === undefined ? undefined : { from }
      );

      return heard !== undefined;
    };

    for (const browser of ["proxy", "playwright"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one after another.
      await expect(passed(browser, "same-origin")).resolves.toBe(true);
      // oxlint-disable-next-line eslint/no-await-in-loop -- one after another.
      await expect(passed(browser, "cross-site")).resolves.toBe(false);
      // oxlint-disable-next-line eslint/no-await-in-loop -- one after another.
      await expect(passed(browser)).resolves.toBe(false);
    }

    for (const server of [
      "pds:alice",
      "host:groups",
      "preload",
      "worker",
      "msw",
      undefined
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one after another.
      await expect(passed(server, "same-origin")).resolves.toBe(false);
    }
  });
});

describe("apps kept in a file", () => {
  let dir: string;
  let terrarium: Terrarium;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "terrarium-apps-"));
    terrarium = await createTerrarium();
  });

  afterAll(async () => {
    await terrarium.dispose();
    await rm(dir, { recursive: true, force: true });
  });

  // A hackathon's teams put their apps in as they arrive, often at once, and each is saved as it's put in: two saves that get in each other's way fail one team's request, or leave a file that a restarted sandbox reads without some of them.
  it("keeps every app put in at once, for a sandbox started again from the file", async () => {
    const file = join(dir, "apps.json");
    const apps = await createApps(terrarium, { file });
    const hosts = Array.from(
      { length: 20 },
      (_, at) => `team${String(at)}.internal`
    );

    await Promise.all(
      hosts.map(async (host) => apps.add({ host, url: "http://127.0.0.1:1" }))
    );

    const restarted = await createApps(terrarium, { file });

    expect(
      restarted
        .list()
        .map(({ host }) => host)
        .toSorted()
    ).toEqual(hosts.toSorted());
  });

  // An app the sandbox couldn't keep would be gone after a restart, so whoever put it in has to hear so, not only the first of them.
  it("fails each request whose app couldn't be saved", async () => {
    const file = join(dir, "unwritable");

    const apps = await createApps(terrarium, { file });

    await mkdir(file);

    const added = await Promise.allSettled([
      apps.add({ host: "one.internal", url: "http://127.0.0.1:1" }),
      apps.add({ host: "two.internal", url: "http://127.0.0.1:1" })
    ]);

    expect(added.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
  });
});
