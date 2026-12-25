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
import { setTimeout as delay } from "node:timers/promises";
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
 * A share's addresses come from tunnels Terrarium starts, so it must find cloudflared without fetching it, read where each tunnel is from what cloudflared prints, give out no address before it's been seen to work, however long that takes, never mistake Cloudflare's own API for a tunnel, say plainly when it can't, and leave no cloudflared running once the share, or the process, is gone: a tunnel left open is the whole sandbox left open. No real tunnel runs here: a stand-in prints what cloudflared prints (`fixtures/cloudflared.js`).
 */

const FAKE = fileURLToPath(
  new URL("./fixtures/cloudflared.js", import.meta.url)
);
const COMMAND = [process.execPath, FAKE] as const;

/** A name that can be looked up at once, and answers. */
const works = {
  resolves: async () => ["192.0.2.1"],
  answers: async () => undefined
} satisfies Partial<Parameters<typeof cloudflared>[0]>;

/** What never comes, until it's no longer wanted. */
const unending = async (signal: AbortSignal): Promise<never> =>
  new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => {
      reject(new Error("stopped waiting"));
    });
  });

const never = new AbortController().signal;

/** For tests that aren't about what an address is waiting on. */
const ignored = (): void => undefined;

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
    const opened = await cloudflared({ ...works, command: [...COMMAND] }).open(
      "http://127.0.0.1:5173",
      never,
      ignored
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
      cloudflared({ ...works, command: [...COMMAND], timeout: 1000 }).open(
        "http://127.0.0.1:5173",
        never,
        ignored
      )
    ).rejects.toThrow(
      /cloudflared gave no address for http:\/\/127\.0\.0\.1:5173 within 1 seconds\.\n[\s\S]*Requesting new quick Tunnel/u
    );
    expect(alive(started()[0]?.pid ?? 0)).toBe(false);
  });

  // Until it's connected, Cloudflare answers at its address with an error of its own, whether or not the name resolves; and for a while after the name does. A browser sent there meanwhile shows a blank page or Cloudflare's error.
  it("is ready only once its tunnel is connected, then its name can be looked up, then it answers at the addresses that has, however long each takes", async () => {
    const named = Promise.withResolvers<string[]>();
    const answered = Promise.withResolvers<undefined>();
    const resolves = vi.fn<(hostname: string) => Promise<string[]>>(
      async () => named.promise
    );
    const answers = vi.fn<
      (hostname: string, addresses: readonly string[]) => Promise<void>
    >(async () => answered.promise);
    const settled = vi.fn<() => void>();
    const steps: string[] = [];

    // Longer than it may take to say where it is, which is all that has a limit.
    await using opened = await cloudflared({
      resolves,
      answers,
      command: [...COMMAND],
      timeout: 1000
    }).open("http://127.0.0.1:5173", never, (what) => {
      steps.push(what);
    });
    const { hostname } = new URL(opened.origin);
    const waiting = (async (): Promise<void> => {
      await opened.ready;
      settled();
    })();

    await vi.waitFor(() => {
      expect(resolves.mock.calls[0]?.[0]).toBe(hostname);
    });
    await delay(1200);
    expect(answers).not.toHaveBeenCalled();
    expect(steps).toEqual(["asking"]);
    named.resolve(["192.0.2.7"]);
    await vi.waitFor(() => {
      expect(answers.mock.calls[0]?.slice(0, 2)).toEqual([
        hostname,
        ["192.0.2.7"]
      ]);
    });
    expect(settled).not.toHaveBeenCalled();
    // Which of the three it's stuck on is what whoever waits is told.
    expect(steps).toEqual(["asking", "answering"]);
    answered.resolve(undefined);
    await waiting;

    vi.stubEnv("FAKE_CLOUDFLARED", "unconnected");
    resolves.mockClear();
    steps.length = 0;

    await using unconnected = await cloudflared({
      ...works,
      resolves,
      command: [...COMMAND],
      timeout: 1000
    }).open("http://127.0.0.1:5173", never, (what) => {
      steps.push(what);
    });

    await expect(
      Promise.race([unconnected.ready, delay(1200, "still waiting")])
    ).resolves.toBe("still waiting");
    expect(resolves).not.toHaveBeenCalled();
    expect(steps).toEqual([]);
  });

  // Nothing else ends the wait, so these have to.
  it("stops waiting for an address to work once its tunnel stops, or nobody wants it", async () => {
    const unwanted = new AbortController();
    const signals: AbortSignal[] = [];
    const transport = cloudflared({
      ...works,
      resolves: async (_, signal) => {
        signals.push(signal);

        return unending(signal);
      },
      command: [...COMMAND]
    });

    await using killed = await transport.open(
      "http://127.0.0.1:5173",
      never,
      ignored
    );
    await using dropped = await transport.open(
      "http://127.0.0.1:5173",
      unwanted.signal,
      ignored
    );

    await vi.waitFor(() => {
      expect(signals).toHaveLength(2);
    });
    process.kill(started()[0]?.pid ?? 0);
    await expect(killed.ready).rejects.toThrow(
      /stopped \(.+\) before https:\/\/[a-z0-9-]+\.trycloudflare\.com worked\.\n[\s\S]*Registered tunnel connection/u
    );
    unwanted.abort();
    await expect(dropped.ready).rejects.toThrow("no longer opening a tunnel");
    // Nothing goes on asking.
    expect(signals.map(({ aborted }) => aborted)).toEqual([true, true]);
  });

  // The share was closed, and mustn't wait on it, nor leave it behind.
  it("gives up on a tunnel, and stops it, once nobody wants it", async () => {
    vi.stubEnv("FAKE_CLOUDFLARED", "silent");

    const unwanted = new AbortController();
    const opening = cloudflared({ ...works, command: [...COMMAND] }).open(
      "http://127.0.0.1:5173",
      unwanted.signal,
      ignored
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

    const failed = cloudflared({ ...works, command: [...COMMAND] }).open(
      "http://127.0.0.1:5173",
      never,
      ignored
    );

    await expect(failed).rejects.toThrow(
      /stopped \(exit code 1\) before giving an address for http:\/\/127\.0\.0\.1:5173\.\n[\s\S]*failed to request quick Tunnel/u
    );
  });

  it("isn't downloaded: without one on PATH it says how to install it, and with one there it runs that", async () => {
    vi.stubEnv("PATH", dir);

    await expect(
      cloudflared({ ...works }).open("http://127.0.0.1:5173", never, ignored)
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
      cloudflared({ ...works }).open("http://127.0.0.1:5173", never, ignored)
    ).rejects.toThrow(`terrarium: ${found} stopped`);
  });

  // A dev server that crashes takes the share with it: no tunnel may be left reaching where it was. Elsewhere than on Windows, one that wasn't stopped goes on without it. On Windows, Node's children die with it anyway, so there it's asked as the process ends, after Terrarium's own goodbye, what's still running; which can't be asked elsewhere, where one that's stopped is still listed until the process that started it hears so.
  it("stops every tunnel it started when the process ends, even by a crash", async () => {
    const script = [
      `import { readFileSync } from "node:fs";`,
      `import { cloudflared } from ${JSON.stringify(pathToFileURL(fileURLToPath(new URL("../cloudflared.ts", import.meta.url))).href)};`,
      `await cloudflared({ command: ${JSON.stringify(COMMAND)}, resolves: async () => [], answers: async () => {} }).open("http://127.0.0.1:5173", new AbortController().signal, () => {});`,
      `await cloudflared({ command: ${JSON.stringify(COMMAND)}, resolves: async () => [], answers: async () => {} }).open("http://127.0.0.1:5173", new AbortController().signal, () => {});`,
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
  /** What each address opened from here on waits for before it works. */
  works: (signal: AbortSignal) => Promise<void>;
} => {
  const transport = {
    opened: [] as string[],
    closed: [] as string[],
    fail: false,
    works: async (_: AbortSignal): Promise<void> => undefined,
    async open(target: string, signal: AbortSignal): Promise<Opened> {
      await Promise.resolve();

      if (transport.fail) {
        throw new Error("no tunnel");
      }

      const origin = `https://t${String(transport.opened.length)}.trycloudflare.com`;

      transport.opened.push(target);

      return {
        origin,
        ready: transport.works(signal),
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
    waiting: ignored,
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
    const faces = through(transport)(opening());

    await expect(faces.app).resolves.toBe("https://t0.trycloudflare.com");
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

  // Whoever is sent to an address that doesn't work yet gets a blank page, and their resolver remembers there's no such place.
  it("tell nobody of an address until it's been seen to work, the app's included", async () => {
    const transport = counting();
    let there = Promise.withResolvers<undefined>();
    const settled = vi.fn<(what: unknown) => void>();

    transport.works = async () => there.promise;

    const faces = through(transport)(opening());
    const app = (async (): Promise<void> => {
      settled(await faces.app);
    })();

    await vi.waitFor(() => {
      expect(transport.opened).toHaveLength(1);
    });
    await delay(10);
    expect(settled).not.toHaveBeenCalled();
    there.resolve(undefined);
    await app;

    there = Promise.withResolvers();

    const alice = faces.open("alice.terrarium.test");

    await vi.waitFor(() => {
      expect(transport.opened).toHaveLength(2);
    });
    expect(faces.origin("alice.terrarium.test")).toBeUndefined();
    expect(faces.host("t1.trycloudflare.com")).toBeUndefined();
    there.resolve(undefined);
    await expect(alice).resolves.toBe("https://t1.trycloudflare.com");
    expect(faces.origin("alice.terrarium.test")).toBe(
      "https://t1.trycloudflare.com"
    );
  });

  // It may be minutes yet, with whoever wants its place waiting.
  it("give up at once on an address that's taken back, or let go of, before it works", async () => {
    const transport = counting();
    const given = opening();
    const faces = through(transport)(given);

    transport.works = unending;

    const [alice, bob] = ["alice.terrarium.test", "bob.terrarium.test"].map(
      async (host) => faces.open(host)
    );

    await vi.waitFor(() => {
      expect(transport.opened).toHaveLength(3);
    });
    await faces.close("alice.terrarium.test");
    await expect(alice).resolves.toBeUndefined();
    expect(transport.closed).toEqual(["https://t1.trycloudflare.com"]);
    expect(given.entrances.size).toBe(2);
    await faces[Symbol.asyncDispose]();
    await expect(bob).resolves.toBeUndefined();
    expect(transport.closed).toHaveLength(3);
    expect(given.entrances.size).toBe(0);
  });

  it("take a host's address back, with its tunnel and its entrance, even one still opening, and give it another when it's next needed", async () => {
    const transport = counting();
    const given = opening();
    const faces = through(transport)(given);

    await faces.app;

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

  // The app's may take a quarter of an hour, and so may theirs: one after the other would be twice that.
  it("give other hosts theirs while the app's is still to come, and let go of them all if it never does", async () => {
    const transport = counting();
    const given = opening();
    const app = Promise.withResolvers<undefined>();

    transport.works = async () =>
      transport.opened.length === 1 ? app.promise : undefined;

    const faces = through(transport)(given);

    await expect(faces.open("alice.terrarium.test")).resolves.toBe(
      "https://t1.trycloudflare.com"
    );
    app.reject(new Error("cloudflared stopped"));
    await expect(faces.app).rejects.toThrow("cloudflared stopped");
    await faces[Symbol.asyncDispose]();
    expect(transport.closed.toSorted()).toEqual([
      "https://t0.trycloudflare.com",
      "https://t1.trycloudflare.com"
    ]);
    expect(given.entrances.size).toBe(0);
  });

  it("try a host's address again after it failed to open, leaving no entrance behind", async () => {
    const transport = counting();
    const given = opening();
    const faces = through(transport)(given);

    await faces.app;
    transport.fail = true;
    // Everyone who asked for it hears so.
    await expect(
      Promise.allSettled([
        faces.open("alice.terrarium.test"),
        faces.open("alice.terrarium.test")
      ])
    ).resolves.toMatchObject([
      { status: "rejected", reason: { message: "no tunnel" } },
      { status: "rejected", reason: { message: "no tunnel" } }
    ]);
    expect([...given.entrances]).toEqual(["http://127.0.0.1:1/app"]);
    transport.fail = false;
    await expect(faces.open("alice.terrarium.test")).resolves.toBe(
      "https://t1.trycloudflare.com"
    );
  });
});
