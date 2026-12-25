import { spawn } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { openBrowser } from "../browser";

/**
 * `terrarium browser` starts a browser that sends everything through the sandbox's proxy and accepts the certificates it makes. That has to be an empty, anonymous profile. Edge signs a new profile in to the Microsoft account Windows is signed in with, by itself, and syncs the person's settings, startup pages and site permissions into it, which would put their data in a temporary folder and their account's session in a browser whose certificate checks are relaxed. What stops it is in the switches the browser is started with, so that's what this checks: whether Edge honours them is checked by hand, as no browser runs here.
 */

vi.mock(import("node:child_process"), async (original) => ({
  ...(await original()),
  // The browser is started detached, and `unref` is all of the child that's used.
  spawn: vi.fn<() => { unref: () => void }>(() => ({
    unref: () => undefined
  })) as unknown as typeof spawn
}));

describe("the browser `terrarium browser` starts", () => {
  let sandbox: Server;
  let profile: string;
  let args: readonly string[];

  beforeAll(async () => {
    // Only the control API's answer about its proxy matters here.
    sandbox = createServer((_, outgoing) => {
      outgoing.writeHead(200, { "content-type": "application/json" });
      outgoing.end(
        JSON.stringify({ port: 2586, spki: ["key"], ca: "certificate" })
      );
    });
    await new Promise<void>((resolve) => {
      sandbox.listen(0, "127.0.0.1", resolve);
    });
    profile = await mkdtemp(join(tmpdir(), "terrarium-browser-test-"));
    await openBrowser({
      control: `http://127.0.0.1:${String((sandbox.address() as AddressInfo).port)}`,
      // Any file that exists: nothing is started.
      chrome: process.execPath,
      profile
    });
    args = vi.mocked(spawn).mock.calls[0]?.[1] ?? [];
  });

  afterAll(async () => {
    await new Promise((resolve) => {
      sandbox.close(resolve);
    });
    await rm(profile, { recursive: true, force: true });
  });

  // A profile is signed in to the sandbox's accounts, and on Linux every user of the machine shares the temporary directory it's kept in.
  it("has a profile no other user of the machine can read or get to first, when it isn't given one", async ({
    skip
  }) => {
    skip(
      process.platform === "win32",
      "Windows has no file modes, and gives each user a temporary directory"
    );
    vi.stubEnv("TMPDIR", profile);

    try {
      const { profile: made } = await openBrowser({
        control: `http://127.0.0.1:${String((sandbox.address() as AddressInfo).port)}`,
        chrome: process.execPath
      });

      expect(dirname(made)).toBe(
        join(profile, `terrarium-browser-${String(process.getuid?.())}`)
      );
      expect((await stat(dirname(made))).mode & 0o777).toBe(0o700);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("is signed in to no one: Edge doesn't sign its new profile in to the person's account", () => {
    // Chromium keeps only the last of a repeated switch, so another --disable-features after this one would turn Edge's sign-in back on.
    const disabled = args
      .findLast((arg) => arg.startsWith("--disable-features="))
      ?.slice("--disable-features=".length)
      .split(",");

    expect(disabled).toContain("msImplicitSignin");
  });

  it("syncs nothing into the profile, or out of it, even if someone signs in", () => {
    expect(args).toContain("--disable-sync");
  });
});
