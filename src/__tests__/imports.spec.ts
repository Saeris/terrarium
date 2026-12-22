import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as v from "valibot";
import { describe, expect, it } from "vite-plus/test";
import manifest from "../../package.json" with { type: "json" };

/**
 * Every test file that imports one of Terrarium's helpers pays for what that helper loads, in every project that uses it. `/playwright` once loaded Miniflare, node-forge and the group host engine for three constants, over 200 modules and half a second a file; this keeps the helpers a test file imports in every run from coming to load them again, unnoticed.
 */

/** Imports one entry of the built package in a fresh process, and prints every module that loaded. */
const LOADS = `
import { registerHooks } from "node:module";
const loaded = [];
registerHooks({ load(url, context, next) { loaded.push(url); return next(url, context); } });
await import(process.argv[1]);
console.log(JSON.stringify(loaded));
`;

const loads = async (entry: string): Promise<string[]> => {
  const { stdout } = await promisify(execFile)(process.execPath, [
    "--input-type=module",
    "--eval",
    LOADS,
    new URL(`../../dist/${entry}.mjs`, import.meta.url).href
  ]);

  return v.parse(v.array(v.string()), JSON.parse(stdout));
};

/** What only a sandbox's own engines need: Workers, the browser proxy's certificates, and sockets. The group host engine loads all three, and the bundler may put it in any chunk, so these are how it shows. */
const HEAVY = /\/node_modules\/(?:miniflare|node-forge|ws)\//u;

describe("what importing a test helper loads", () => {
  it.each(["playwright", "vitest", "vitest-setup", "msw", "oauth", "atcute"])(
    "/%s loads no Miniflare, node-forge or group host engine",
    async (entry) => {
      expect((await loads(entry)).filter((url) => HEAVY.test(url))).toEqual([]);
    }
  );

  // Without this, a hook that saw nothing would pass the test above.
  it("sees them where they're needed: the sandbox loads Miniflare", async () => {
    expect((await loads("index")).some((url) => HEAVY.test(url))).toBe(true);
  });

  // Each atcute package is an optional peer: a test that uses passwordSession alone mustn't need the OAuth client installed, nor anything else it doesn't call.
  it("/atcute loads no atcute package until a helper asks for its own", async () => {
    expect(
      (await loads("atcute")).filter((url) =>
        url.includes("/node_modules/@atcute/")
      )
    ).toEqual([]);
  });

  // An account's `handler` uses those same peers, so the sandbox mustn't need one installed to start, nor load one before a test asks an account for its handler. It loads atcute's own packages that it depends on, which shows the hook sees atcute's packages at all.
  it("the sandbox loads atcute's packages it depends on, and none of its optional ones", async () => {
    const atcute = (await loads("index"))
      .map((url) => /\/node_modules\/(?<name>@atcute\/[^/]+)\//u.exec(url))
      .map((found) => found?.groups?.["name"])
      .filter((name) => name !== undefined);
    const peers = Object.keys(manifest.peerDependencies).filter((name) =>
      name.startsWith("@atcute/")
    );

    expect(atcute).toContain("@atcute/did-plc");
    expect(atcute.filter((name) => peers.includes(name))).toEqual([]);
  });
});
