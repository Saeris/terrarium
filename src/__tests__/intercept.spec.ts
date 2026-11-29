import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { intercept, type Interception } from "../intercept";

/**
 * A dev server on a laptop reaches a sandbox on another machine, which can stop, restart or drop a connection while the dev server runs. When a forwarded request can't get there, the process has to be told where it was going and why it failed: "fetch failed" says neither. A PDS in the sandbox making the request, such as the reference PDS writing to the PLC directory, passes an XRPC error's message on, so the answer is one.
 */

describe("a request the sandbox never answers", () => {
  let sandbox: Server;
  let control: string;
  let interception: Interception;

  beforeAll(async () => {
    // A sandbox that says it's there, then drops every request it's forwarded, as one going away does.
    sandbox = createServer((incoming, outgoing) => {
      if (incoming.url === "/health") {
        outgoing.writeHead(200, { "content-type": "application/json" });
        outgoing.end("{}");

        return;
      }

      incoming.socket.destroy();
    });
    await new Promise<void>((resolve) => {
      sandbox.listen(0, "127.0.0.1", resolve);
    });
    control = `http://127.0.0.1:${String((sandbox.address() as AddressInfo).port)}`;
    interception = await intercept({ control, unowned: "refuse" });
  });

  afterAll(async () => {
    interception.close();
    await new Promise((resolve) => {
      sandbox.close(resolve);
    });
  });

  it("answers as an XRPC error that says which sandbox, for what, and why", async () => {
    const answer = await fetch("https://plc.directory/did:plc:nobody", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}"
    });

    expect(answer.status).toBe(502);
    await expect(answer.json()).resolves.toEqual({
      error: "UpstreamFailure",
      message: expect.stringMatching(
        new RegExp(
          `^Terrarium couldn't reach the sandbox at ${control} for https://plc\\.directory/did:plc:nobody \\(.+\\)\\.$`,
          "u"
        )
      )
    });
  });
});
