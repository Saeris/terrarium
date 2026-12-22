import { createServer, type Server as TcpServer } from "node:net";
import { tmpdir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { intercept } from "../intercept";
import { serve } from "../serve";
import { isRunning, startServer } from "../server";
import { PROCESS_HOOK_MS } from "./hooks";

/**
 * Before a run gives a sandbox its config's accounts and points a command at it, it asks whether one is there. Another program's 200 isn't a yes, or its command fails on whatever that program says next; and one that takes the connection and never answers mustn't keep a CI job until its limit.
 */

/** Something that takes every connection and says nothing. */
const silent = async (): Promise<{ url: string } & Disposable> => {
  const server: TcpServer = createServer((socket) => {
    socket.on("error", () => undefined);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address();

  return {
    url: `http://127.0.0.1:${String(typeof address === "object" ? address?.port : address)}`,
    [Symbol.dispose]: () => {
      server.close();
    }
  };
};

describe("asking whether a sandbox is running", () => {
  it("gives up on something that never answers", async () => {
    using quiet = await silent();

    await Promise.all([
      expect(isRunning(quiet.url)).resolves.toBe(false),
      expect(intercept({ control: quiet.url })).rejects.toThrow(
        `found no sandbox at ${quiet.url}`
      )
    ]);
  }, 20_000);

  it.each([
    ["words", (): Response => new Response("fine")],
    ["JSON of its own", (): Response => Response.json({ status: "ok" })]
  ])("isn't satisfied by another program's %s", async (_, answer) => {
    await using other = await serve(async () => answer(), {
      host: "127.0.0.1",
      port: 0
    });

    await expect(isRunning(other.url)).resolves.toBe(false);
    await expect(intercept({ control: other.url })).rejects.toThrow(
      "isn't a Terrarium sandbox's"
    );
  });
});

// Two sandboxes on one machine need ports neither chose, and whoever asks for "any" has to be told which it got.
describe("a sandbox on port 0", () => {
  it("says the port it got", async () => {
    await using listening = await serve(
      async (request) => new Response(request.url),
      { host: "127.0.0.1", port: 0 }
    );

    expect(new URL(listening.url).port).not.toBe("0");
    await expect((await fetch(`${listening.url}/x`)).text()).resolves.toBe(
      `${listening.url}/x`
    );
  });

  it(
    "takes a free port for everything it opens, beside another that does",
    async () => {
      await using one = await startServer({ port: 0 });
      await using two = await startServer({ port: 0 });
      const urls = await Promise.all(
        [one, two].map(async (server) => {
          const alice = await server.terrarium.createAccount({ name: "alice" });
          const health = (await (
            await fetch(`${server.url}/health`)
          ).json()) as { local: { plc: string; jetstream: string } };

          // What the control API says is where they are.
          expect(health.local).toEqual({
            plc: server.plcUrl,
            jetstream: server.jetstreamUrl
          });
          expect((await fetch(`${server.plcUrl}/${alice.did}`)).status).toBe(
            200
          );
          expect(
            (
              await fetch(
                `${alice.local ?? ""}/xrpc/com.atproto.repo.describeRepo?repo=${alice.did}`
              )
            ).status
          ).toBe(200);
          expect((await fetch(`${server.proxy.url}/ca.pem`)).status).toBe(200);

          return [
            server.url,
            server.plcUrl,
            server.jetstreamUrl,
            server.proxy.url,
            alice.local ?? ""
          ];
        })
      );
      const ports = urls.flat().map((url) => new URL(url).port);

      expect(new Set(ports).size).toBe(10);
      expect(ports).not.toContain("0");
    },
    PROCESS_HOOK_MS
  );

  // A CI job that restores a state directory finds another's PDS where its own was.
  it(
    "gives an account it kept a free port again",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "terrarium-any-"));

      try {
        let before: string;

        {
          await using first = await startServer({ dir, port: 0 });

          before =
            (await first.terrarium.createAccount({ name: "alice" })).local ??
            "";
        }

        // oxlint-disable-next-line eslint/no-unused-vars -- held for its scope, which is what `using` is for.
        await using _taken = await serve(async () => new Response(), {
          host: "127.0.0.1",
          port: Number(new URL(before).port)
        });
        await using again = await startServer({ dir, port: 0 });
        const alice = again.terrarium.account("alice");

        expect(alice?.local).not.toBe(before);
        expect(
          (
            await fetch(
              `${alice?.local ?? ""}/xrpc/com.atproto.repo.describeRepo?repo=${alice?.did ?? ""}`
            )
          ).status
        ).toBe(200);
      } finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 10 });
      }
    },
    PROCESS_HOOK_MS
  );
});
