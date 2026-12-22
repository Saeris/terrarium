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
import type { Opening } from "../share";
import { through, type Opened, type Transport } from "../transport";

/**
 * A share's addresses come from tunnels Terrarium starts, so it must find cloudflared without fetching it, read where each tunnel is from what cloudflared prints, never mistake Cloudflare's own API for a tunnel, say plainly when it can't, and leave no cloudflared running once the share, or the process, is gone: a tunnel left open is the whole sandbox left open. No real tunnel runs here: a stand-in prints what cloudflared prints (`fixtures/cloudflared.js`).
 */

const FAKE = fileURLToPath(
  new URL("./fixtures/cloudflared.js", import.meta.url)
);
const COMMAND = [process.execPath, FAKE] as const;

/** A name that can be looked up at once. */
const resolves = async (): Promise<boolean> => true;

const never = new AbortController().signal;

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

const ready = async (
  given: Partial<Parameters<typeof cloudflared>[0]> = {}
): Promise<boolean> => {
  await using opened = await cloudflared({
    resolves,
    command: [...COMMAND],
    ...given
  }).open("http://127.0.0.1:5173", never);

  return opened.ready;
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
    const opened = await cloudflared({ resolves, command: [...COMMAND] }).open(
      "http://127.0.0.1:5173",
      never
    );
    const [{ args, pid } = { args: [], pid: 0 }] = started();

    expect(opened.origin).toMatch(
      /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/u
    );
    expect(args).toEqual([
      "tunnel",
      "--config",
      "",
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
      cloudflared({ resolves, command: [...COMMAND], timeout: 1000 }).open(
        "http://127.0.0.1:5173",
        never
      )
    ).rejects.toThrow(
      /cloudflared gave no address for http:\/\/127\.0\.0\.1:5173 within 1 seconds\.\n[\s\S]*Requesting new quick Tunnel/u
    );
    expect(alive(started()[0]?.pid ?? 0)).toBe(false);
  });

  // Until it's connected, Cloudflare answers at its address with an error of its own, whether or not the name resolves.
  it("is ready once its tunnel is connected and its name can be looked up", async () => {
    await expect(ready()).resolves.toBe(true);
    await expect(ready({ resolves: async () => false })).resolves.toBe(false);
    vi.stubEnv("FAKE_CLOUDFLARED", "unconnected");
    await expect(ready({ timeout: 1000 })).resolves.toBe(false);
  });

  // The share was closed, and mustn't wait on it, nor leave it behind.
  it("gives up on a tunnel, and stops it, once nobody wants it", async () => {
    vi.stubEnv("FAKE_CLOUDFLARED", "silent");

    const unwanted = new AbortController();
    const opening = cloudflared({ resolves, command: [...COMMAND] }).open(
      "http://127.0.0.1:5173",
      unwanted.signal
    );

    await vi.waitFor(() => {
      expect(started()).toHaveLength(1);
    });
    unwanted.abort();
    await expect(opening).rejects.toThrow("no longer opening a tunnel");
    expect(alive(started()[0]?.pid ?? 0)).toBe(false);
  });

  // cloudflared names Cloudflare's API, under trycloudflare.com too, when it can't reach it: that's no tunnel.
  it("says what cloudflared said when it stops before giving an address, and never takes Cloudflare's API for one", async () => {
    vi.stubEnv("FAKE_CLOUDFLARED", "fail");

    const failed = cloudflared({ resolves, command: [...COMMAND] }).open(
      "http://127.0.0.1:5173",
      never
    );

    await expect(failed).rejects.toThrow(
      /stopped \(exit code 1\) before giving an address for http:\/\/127\.0\.0\.1:5173\.\n[\s\S]*failed to request quick Tunnel/u
    );
  });

  it("isn't downloaded: without one on PATH it says how to install it, and with one there it runs that", async () => {
    vi.stubEnv("PATH", dir);

    await expect(
      cloudflared({ resolves }).open("http://127.0.0.1:5173", never)
    ).rejects.toThrow(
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

    await expect(
      cloudflared({ resolves }).open("http://127.0.0.1:5173", never)
    ).rejects.toThrow(`terrarium: ${found} stopped`);
  });

  // A dev server that crashes takes the share with it: no tunnel may be left reaching where it was. Elsewhere than on Windows, one that wasn't stopped goes on without it. On Windows, Node's children die with it anyway, so there it's asked as the process ends, after Terrarium's own goodbye, what's still running; which can't be asked elsewhere, where one that's stopped is still listed until the process that started it hears so.
  it("stops every tunnel it started when the process ends, even by a crash", async () => {
    const script = [
      `import { readFileSync } from "node:fs";`,
      `import { cloudflared } from ${JSON.stringify(pathToFileURL(fileURLToPath(new URL("../cloudflared.ts", import.meta.url))).href)};`,
      `await cloudflared({ command: ${JSON.stringify(COMMAND)}, resolves: async () => true }).open("http://127.0.0.1:5173", new AbortController().signal);`,
      `await cloudflared({ command: ${JSON.stringify(COMMAND)}, resolves: async () => true }).open("http://127.0.0.1:5173", new AbortController().signal);`,
      `const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };`,
      `if (process.platform === "win32") process.on("exit", () => {`,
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

    if (process.platform === "win32") {
      expect(crashed).toContain("still running as the process ended: 0");
    }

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
        ready: true,
        async [Symbol.asyncDispose]() {
          transport.closed.push(origin);
        }
      };
    }
  };

  return transport;
};

/** What a share gives whoever finds it addresses: entrances that are only counted. */
const opening = (): Opening & { entrances: Set<string> } => {
  const entrances = new Set<string>();
  let count = 0;

  return {
    entrances,
    signal: never,
    async listen(host) {
      count += 1;

      const target = `http://127.0.0.1:${String(count)}/${host ?? "app"}`;

      entrances.add(target);

      return {
        target,
        async [Symbol.asyncDispose]() {
          entrances.delete(target);
        }
      };
    }
  };
};

describe("faces through a transport", () => {
  it("give the app an address at once, and each other host one of its own the first time it's needed, once however often it's asked, each to an entrance of its own", async () => {
    const transport = counting();
    const faces = await through(transport)(opening());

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
      "http://127.0.0.1:1/app",
      "http://127.0.0.1:2/alice.terrarium.test"
    ]);

    await faces[Symbol.asyncDispose]();

    expect(transport.closed.toSorted()).toEqual([
      "https://t0.trycloudflare.com",
      "https://t1.trycloudflare.com"
    ]);
  });

  it("take a host's address back, with its tunnel and its entrance, even one still opening, and give it another when it's next needed", async () => {
    const transport = counting();
    const given = opening();
    const faces = await through(transport)(given);
    const unused = faces.open("alice.terrarium.test");

    await faces.close("alice.terrarium.test");
    await expect(unused).resolves.toBeUndefined();
    expect(faces.origin("alice.terrarium.test")).toBeUndefined();
    expect(transport.closed).toEqual(["https://t1.trycloudflare.com"]);
    expect([...given.entrances]).toEqual(["http://127.0.0.1:1/app"]);
    await expect(faces.open("alice.terrarium.test")).resolves.toBe(
      "https://t2.trycloudflare.com"
    );
  });

  it("try a host's address again after it failed to open, leaving no entrance behind", async () => {
    const transport = counting();
    const given = opening();
    const faces = await through(transport)(given);

    transport.fail = true;
    await expect(faces.open("alice.terrarium.test")).rejects.toThrow(
      "no tunnel"
    );
    expect([...given.entrances]).toEqual(["http://127.0.0.1:1/app"]);
    transport.fail = false;
    await expect(faces.open("alice.terrarium.test")).resolves.toBe(
      "https://t1.trycloudflare.com"
    );
  });
});
