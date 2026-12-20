import { execFile } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from "vite-plus/test";
import { cloudflared } from "../cloudflared";
import { through, type Opened, type Transport } from "../transport";

/**
 * A share's addresses come from tunnels Terrarium starts, so it must find cloudflared without fetching it, read where each tunnel is from what cloudflared prints, never mistake Cloudflare's own API for a tunnel, say plainly when it can't, and leave no cloudflared running once the share, or the process, is gone: a tunnel left open is the whole sandbox left open. No real tunnel runs here: a stand-in prints what cloudflared prints (`fixtures/cloudflared.js`).
 */

const FAKE = fileURLToPath(
  new URL("./fixtures/cloudflared.js", import.meta.url)
);
const COMMAND = [process.execPath, FAKE] as const;

let dir: string;
let log: string;

/** What each cloudflared started was asked, and which process it was. */
const started = (): { args: string[]; pid: number }[] =>
  readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { args: string[]; pid: number });

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
};

describe("cloudflared", () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "terrarium-cloudflared-"));
    log = join(dir, "log");
    vi.stubEnv("FAKE_CLOUDFLARED_LOG", log);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it("gives the address a quick tunnel says it's at, and stops the tunnel when it's let go of", async () => {
    const opened = await cloudflared({ command: [...COMMAND] }).open(
      "http://127.0.0.1:5173"
    );
    const [{ args, pid } = { args: [], pid: 0 }] = started();

    expect(opened.origin).toMatch(
      /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/u
    );
    expect(args).toEqual([
      "tunnel",
      "--no-autoupdate",
      "--url",
      "http://127.0.0.1:5173"
    ]);
    expect(alive(pid)).toBe(true);

    await opened[Symbol.asyncDispose]();

    expect(alive(pid)).toBe(false);
  });

  it("says so, and stops it, when a tunnel doesn't say where it is in time", async () => {
    vi.stubEnv("FAKE_CLOUDFLARED", "silent");

    await expect(
      cloudflared({ command: [...COMMAND], timeout: 1000 }).open(
        "http://127.0.0.1:5173"
      )
    ).rejects.toThrow(
      /cloudflared gave no address for http:\/\/127\.0\.0\.1:5173 within 1 seconds\.\n[\s\S]*Requesting new quick Tunnel/u
    );
    expect(alive(started()[0]?.pid ?? 0)).toBe(false);
  });

  // cloudflared names Cloudflare's API, under trycloudflare.com too, when it can't reach it: that's no tunnel.
  it("says what cloudflared said when it stops before giving an address, and never takes Cloudflare's API for one", async () => {
    vi.stubEnv("FAKE_CLOUDFLARED", "fail");

    const failed = cloudflared({ command: [...COMMAND] }).open(
      "http://127.0.0.1:5173"
    );

    await expect(failed).rejects.toThrow(
      /stopped \(exit code 1\) before giving an address for http:\/\/127\.0\.0\.1:5173\.\n[\s\S]*failed to request quick Tunnel/u
    );
  });

  it("isn't downloaded: without one on PATH it says how to install it, and with one there it runs that", async () => {
    vi.stubEnv("PATH", dir);

    await expect(cloudflared().open("http://127.0.0.1:5173")).rejects.toThrow(
      /needs cloudflared, which isn't on your PATH\. Install it .*brew install cloudflared.*developers\.cloudflare\.com.*doesn't download it/u
    );

    // Something by its name, which stops at once: Node itself on Windows, where only an executable can be run without a shell, and a script elsewhere.
    const found = join(
      dir,
      process.platform === "win32" ? "cloudflared.exe" : "cloudflared"
    );

    if (process.platform === "win32") {
      try {
        linkSync(process.execPath, found);
      } catch {
        copyFileSync(process.execPath, found);
      }
    } else {
      writeFileSync(found, "#!/bin/sh\nexit 3\n");
      chmodSync(found, 0o755);
    }

    await expect(cloudflared().open("http://127.0.0.1:5173")).rejects.toThrow(
      `terrarium: ${found} stopped`
    );
  });

  // A dev server that crashes takes the share with it: no tunnel may be left reaching where it was. Checked as the process ends, after Terrarium's own goodbye: on Windows, Node's children die with it anyway, so only what's still running then says whether Terrarium stopped them, as it must where nothing else does.
  it("stops every tunnel it started when the process ends, even by a crash", async () => {
    const script = [
      `import { readFileSync } from "node:fs";`,
      `import { cloudflared } from ${JSON.stringify(pathToFileURL(fileURLToPath(new URL("../cloudflared.ts", import.meta.url))).href)};`,
      `await cloudflared({ command: ${JSON.stringify(COMMAND)} }).open("http://127.0.0.1:5173");`,
      `await cloudflared({ command: ${JSON.stringify(COMMAND)} }).open("http://127.0.0.1:5173");`,
      `const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };`,
      `process.on("exit", () => {`,
      `  const pids = readFileSync(${JSON.stringify(log)}, "utf8").trim().split("\\n").map((line) => JSON.parse(line).pid);`,
      `  const until = Date.now() + 5000;`,
      `  while (Date.now() < until && pids.some(alive)) {}`,
      `  process.stderr.write("still running as the process ended: " + pids.filter(alive).length + "\\n");`,
      `});`,
      `throw new Error("the dev server crashed");`
    ].join("\n");
    const crashed = await new Promise<string>((resolve) => {
      execFile(
        process.execPath,
        ["--input-type=module", "--eval", script],
        { env: { ...process.env, FAKE_CLOUDFLARED_LOG: log } },
        (_, __, stderr) => {
          resolve(stderr);
        }
      );
    });
    const pids = started().map(({ pid }) => pid);

    expect(crashed).toContain("the dev server crashed");
    expect(crashed).toContain("still running as the process ended: 0");
    expect(pids).toHaveLength(2);
    await vi.waitFor(() => {
      expect(pids.filter(alive)).toEqual([]);
    });
  });
});

/** A transport whose addresses are made up, counting what it opens and what it lets go of. */
const counting = (): Transport & {
  opened: string[];
  closed: string[];
  fail: boolean;
} => {
  const transport = {
    opened: [] as string[],
    closed: [] as string[],
    fail: false,
    async open(target: string): Promise<Opened> {
      await Promise.resolve();

      if (transport.fail) {
        throw new Error("no tunnel");
      }

      const origin = `https://t${String(transport.opened.length)}.trycloudflare.com`;

      transport.opened.push(target);

      return {
        origin,
        async [Symbol.asyncDispose]() {
          transport.closed.push(origin);
        }
      };
    }
  };

  return transport;
};

describe("faces through a transport", () => {
  it("give the app an address at once, and each other host one of its own the first time it's needed, once however often it's asked", async () => {
    const transport = counting();
    const faces = await through(transport, "http://127.0.0.1:5173");

    expect(faces.app).toBe("https://t0.trycloudflare.com");
    expect(faces.origin("alice.terrarium.test")).toBeUndefined();

    const [one, two] = await Promise.all([
      faces.open("alice.terrarium.test"),
      faces.open("alice.terrarium.test")
    ]);

    expect([one, two]).toEqual([
      "https://t1.trycloudflare.com",
      "https://t1.trycloudflare.com"
    ]);
    expect(faces.origin("alice.terrarium.test")).toBe(one);
    expect(faces.host("t1.trycloudflare.com")).toBe("alice.terrarium.test");
    expect(faces.host("t0.trycloudflare.com")).toBeUndefined();
    expect(transport.opened).toEqual([
      "http://127.0.0.1:5173",
      "http://127.0.0.1:5173"
    ]);

    await faces[Symbol.asyncDispose]();

    expect(transport.closed.toSorted()).toEqual([
      "https://t0.trycloudflare.com",
      "https://t1.trycloudflare.com"
    ]);
    await expect(faces.open("bob.terrarium.test")).resolves.toBeUndefined();
    expect(transport.opened).toHaveLength(2);
  });

  it("try a host's address again after it failed to open", async () => {
    const transport = counting();
    const faces = await through(transport, "http://127.0.0.1:5173");

    transport.fail = true;
    await expect(faces.open("alice.terrarium.test")).rejects.toThrow(
      "no tunnel"
    );
    transport.fail = false;
    await expect(faces.open("alice.terrarium.test")).resolves.toBe(
      "https://t1.trycloudflare.com"
    );
  });
});
