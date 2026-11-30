import {
  createServer,
  type IncomingHttpHeaders,
  type Server as HttpServer
} from "node:http";
import type { AddressInfo } from "node:net";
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
});
