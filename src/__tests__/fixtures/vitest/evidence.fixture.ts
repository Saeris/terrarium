import { setTimeout as pause } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Terrarium } from "../../../terrarium";

/**
 * A suite that fails on purpose, run by `vitest.spec.ts` in a Vitest of its own: each test asks the PLC directory for a DID it doesn't have, which the sandbox records as a failed request, and some then fail on something unrelated, as a test whose real cause was a refusal nothing surfaced does. With `TERRARIUM_URL`, the sandbox is another process's, reached through the preload; without, it's this one's.
 */

const control = process.env["TERRARIUM_URL"];
const secret = process.env["EVIDENCE_SECRET"] ?? "";
let terrarium: Terrarium | undefined;

/** A JWT signed with the secret, which must never reach the output. */
const jwt = [
  { alg: "ES256", typ: "JWT" },
  { iss: "did:plc:evidenceissuer", aud: "did:web:plc.directory" }
]
  .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
  .concat(secret)
  .join(".");

const ask = async (url: string): Promise<void> => {
  const request = new Request(url, {
    headers: { authorization: `Bearer ${jwt}`, cookie: `session=${secret}` }
  });

  await (terrarium ? terrarium.fetch(request) : fetch(request));
};

/** Ask for a DID the directory doesn't have: a refusal the test itself never looks at. */
const resolve = async (did: string): Promise<void> =>
  ask(`https://plc.directory/${did}`);

/** A line on the reference PDS's stderr, as this process's sandbox records it. */
const print = (line: string): void => {
  terrarium?.events.record({
    kind: "output",
    from: "pds:reference",
    data: { stream: "stderr", line }
  });
};

/** What the reference PDS prints for every first request, in a dev server: the same lines each time. */
const nonce = (): void => {
  print(
    `OAuthProvider error (OAuth "use_dpop_nonce" error): UseDpopNonceError: Authorization server requires nonce in DPoP proof`
  );
  print("    at DpopManager.checkProof (dpop-manager.js:85:19)");
  print("  error: 'use_dpop_nonce',");
  print("  status: 400,");
  print("  [cause]: undefined");
  print("}");
};

describe("the fixture", () => {
  beforeAll(async () => {
    // Loaded only when it's this process's sandbox: loading the sandbox's modules through Vite is a second or two of this run.
    terrarium =
      control === undefined
        ? await (await import("../../../terrarium")).createTerrarium()
        : undefined;
  });

  afterAll(async () => {
    await terrarium?.dispose();
  });

  it("passes after a refusal", async () => {
    await resolve("did:plc:passesaaaaaaaaaaaaaaaaaa");
    expect(true).toBe(true);
  });

  it("fails after a refusal", async () => {
    await resolve("did:plc:failsaaaaaaaaaaaaaaaaaaa");
    await ask(
      "https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle?handle=nobody.test"
    );
    expect("signed in").toBe("signed out");
  });

  it("fails after a refusal that reads as a workflow command", async () => {
    terrarium?.mount("forges.example.test", async () =>
      Response.json(
        { error: "Nope", message: "##[error]forged\r::error::forged" },
        { status: 400 }
      )
    );
    await ask("https://forges.example.test/");
    expect("signed in").toBe("signed out");
  });

  describe.concurrent("at the same time", () => {
    it("fails while another test runs", async () => {
      await resolve("did:plc:overlapsaaaaaaaaaaaaaaaa");
      await pause(300);
      expect("signed in").toBe("signed out");
    });

    it("runs alongside", async () => {
      await pause(100);
      await resolve("did:plc:alongsideaaaaaaaaaaaaaaa");
      expect(true).toBe(true);
    });
  });

  // The rest need this process's sandbox, to make it stall, print, or fill its log.
  describe.skipIf(control !== undefined)("in this process", () => {
    it("fails while a request is still unanswered", async () => {
      // A service that never answers, as a page waits on until its test times out.
      terrarium?.mount(
        "stalls.example.test",
        async () => new Promise(() => {})
      );
      void terrarium?.fetch(new Request("https://stalls.example.test/feed"));
      await pause(2100);
      expect("loaded").toBe("still loading");
    });

    it("fails after a process printed the same lines over and over", () => {
      nonce();
      print("the line that matters");
      nonce();
      nonce();

      expect("signed in").toBe("signed out");
    });

    it("fails after more events than the log keeps", () => {
      for (let at = 0; at < 11_000; at++) {
        terrarium?.events.record({
          kind: "output",
          from: "pds:alice",
          data: { stream: "stdout", line: "busy" }
        });
      }

      expect("kept").toBe("dropped");
    });
  });
});
