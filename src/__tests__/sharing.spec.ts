import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Interface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import {
  createLogger,
  createServer,
  type InlineConfig,
  type ViteDevServer
} from "vite";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from "vite-plus/test";
import { WebSocket } from "ws";
import type { Sharing, TerrariumConfig, TerrariumPlugin } from "../config";
import { answers, type resolves } from "../resolving";
import { startServer, type Server } from "../server";
import type { Awaiting } from "../transport";
import { terrarium } from "../vite";
import { PROCESS_HOOK_MS } from "./hooks";
import { freePorts, sandboxPorts } from "./ports";

vi.mock(import("../resolving"), () => ({
  // The stand-in's names are nobody's to look up, nor to ask anything at.
  resolves: vi.fn<typeof resolves>(async () => ["192.0.2.1"]),
  answers: vi.fn<typeof answers>(async () => undefined)
}));

/**
 * How a developer shares a dev server: by the Vite plugin's option, its `api`, or the terminal. What the terminal says is what they decide on, so it must name exactly whom a key lets in, and take nothing a stranger wrote for its own words. And whatever becomes of the dev server, its options, or the developer's own cloudflared settings, no tunnel may lead anywhere but behind the gate. cloudflared isn't run: a stand-in prints what it prints (`fixtures/cloudflared.js`).
 */

const FAKE = [
  process.execPath,
  fileURLToPath(new URL("./fixtures/cloudflared.js", import.meta.url))
] as const;

interface Started {
  readonly args: readonly string[];
  readonly pid: number;
  readonly host: string;
  readonly settings: readonly string[];
}

const alive = ({ pid }: Started): boolean => {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
};

/** Where a cloudflared was told its tunnel leads. */
const ends = ({ args }: Started): number =>
  Number(new URL(args.at(-1) ?? "").port);

/** What's said at `path` by whatever listens on `port`, asked for as `host`: its status, 0 when nothing does, its body and the cookie it gives. */
const ask = async (
  port: number,
  host: string,
  path: string,
  headers: Record<string, string> = {},
  method = "GET"
): Promise<{ status: number; body: string; cookie: string }> =>
  new Promise((resolve) => {
    httpRequest(
      { host: "127.0.0.1", port, path, method, headers: { ...headers, host } },
      (response) => {
        let body = "";

        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
        });
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            body,
            cookie: response.headers["set-cookie"]?.[0]?.split(";")[0] ?? ""
          });
        });
      }
    )
      .on("error", () => {
        resolve({ status: 0, body: "", cookie: "" });
      })
      .end();
  });

/** As `vite dev` runs at a developer's machine, which the plugin tells from Vitest, and from a CI job, by its environment. */
const outsideVitest = async <T>(work: () => Promise<T>): Promise<T> => {
  vi.stubEnv("VITEST", undefined);
  vi.stubEnv("CI", undefined);

  try {
    return await work();
  } finally {
    vi.unstubAllEnvs();
  }
};

/** Restart `server` as an edited config would, with `plugins` in place of its own. */
const restartWith = async (
  server: ViteDevServer,
  plugins: InlineConfig["plugins"]
): Promise<void> => {
  Object.assign(server.config.inlineConfig, { plugins });
  await outsideVitest(async () => server.restart());
};

const pluginOf = (
  server: ViteDevServer
): NonNullable<TerrariumPlugin["api"]> => {
  const plugin = server.config.plugins.find(
    (each): each is TerrariumPlugin => each.name === "terrarium"
  );

  if (plugin?.api === undefined) {
    throw new Error("The dev server has no Terrarium plugin.");
  }

  return plugin.api;
};

const apiOf = (server: ViteDevServer): Sharing => pluginOf(server).share;

/** Vite's shortcuts bound to a terminal a person is at, and a way to press one. */
const terminalOf = (
  server: ViteDevServer
): ((key: string) => Promise<void>) & Disposable => {
  const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  const ci = process.env["CI"];

  Object.defineProperty(process.stdin, "isTTY", {
    value: true,
    configurable: true
  });
  delete process.env["CI"];
  server.bindCLIShortcuts({ print: false });

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Vite's own record of its shortcuts, where a key a person presses arrives.
  const { rl } =
    (server as unknown as { _shortcutsState?: { rl: Interface } })
      ._shortcutsState ?? {};

  return Object.assign(
    async (key: string) => {
      // As long as a person takes to read who they're asked about.
      await delay(350);
      rl?.emit("line", key);
    },
    {
      [Symbol.dispose]: () => {
        if (tty === undefined) {
          Reflect.deleteProperty(process.stdin, "isTTY");
        } else {
          Object.defineProperty(process.stdin, "isTTY", tty);
        }

        if (ci !== undefined) {
          process.env["CI"] = ci;
        }
      }
    }
  );
};

/** Have the addresses that `held` says take until the test says to work, each waiting on `awaiting`, and the terminal's patience with them be short: only the next, unless said. */
const slowly = (
  awaiting: Awaiting = "publishing",
  held = (at: number): boolean => at === 0
): PromiseWithResolvers<undefined> => {
  const there = Promise.withResolvers<undefined>();
  const wait = globalThis.setTimeout;
  let count = 0;

  vi.mocked(answers).mockImplementation(async (_, __, signal, on) => {
    const at = count;

    count += 1;

    if (!held(at)) {
      return;
    }

    const stopped = new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        reject(new Error("stopped waiting"));
      });
    });

    on(awaiting);
    await Promise.race([there.promise, stopped]);
  });
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    then: () => void,
    ms?: number,
    ...rest: unknown[]
  ) =>
    Reflect.apply(wait, globalThis, [
      then,
      ms === 20_000 ? 50 : ms,
      ...rest
    ])) as typeof setTimeout);

  return there;
};

describe("sharing a dev server", () => {
  let sandbox: Server;
  let port: number;
  let root: string;
  let log: string;
  let lines: string[];
  let servers: ViteDevServer[];

  beforeAll(async () => {
    const ports = await sandboxPorts();

    ({ port } = ports);
    sandbox = await startServer(ports);
  }, PROCESS_HOOK_MS);

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "terrarium-sharing-"));
    log = join(root, "cloudflared.log");
    writeFileSync(log, "");
    writeFileSync(
      join(root, "index.html"),
      "<!doctype html><title>Shared</title>"
    );
    writeFileSync(join(root, "main.js"), "export const secret = 1;");
    lines = [];
    servers = [];
    // Set by hand: the stand-in is started once the dev server listens, by when `outsideVitest` has put the rest back.
    process.env["FAKE_CLOUDFLARED_LOG"] = log;
  });

  afterEach(async () => {
    for (const server of servers) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one after another, as they were made.
      await server.close();
    }

    delete process.env["FAKE_CLOUDFLARED_LOG"];
    rmSync(root, { recursive: true, force: true });
  }, PROCESS_HOOK_MS);

  afterAll(async () => {
    await sandbox.close();
  }, PROCESS_HOOK_MS);

  /** Every cloudflared started, as it saw itself. */
  const started = (): Started[] =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Started);

  const last = (): string => lines.at(-1) ?? "";

  const said = (): string => lines.join("\n");

  const invitations = (): URL[] =>
    lines.flatMap((line) =>
      (/https:\S+\/@terrarium\/join\?invite=[\w-]+/u.exec(line) ?? []).map(
        (link) => new URL(link)
      )
    );

  const options = (share?: TerrariumConfig["share"]): TerrariumConfig => ({
    port,
    app: "web.internal",
    ...(share !== undefined && { share })
  });

  const say = (message: string): void => {
    lines.push(stripVTControlCharacters(message));
  };

  const develop = async (
    config: TerrariumConfig,
    server: InlineConfig["server"] = {},
    plugin = terrarium
  ): Promise<{ server: ViteDevServer; devPort: number }> => {
    const devPort = await freePorts();
    const customLogger = createLogger("info");

    customLogger.info = say;
    customLogger.warn = say;
    customLogger.error = say;

    const made = await outsideVitest(async () =>
      createServer({
        configFile: false,
        root,
        customLogger,
        server: {
          host: "127.0.0.1",
          port: devPort,
          strictPort: true,
          ...server
        },
        plugins: [plugin(config)]
      })
    );

    servers.push(made);
    await made.listen();

    return { server: made, devPort };
  };

  const invited = async (count = 1): Promise<URL> => {
    await vi.waitFor(
      () => {
        expect(invitations()).toHaveLength(count);
      },
      { timeout: 15_000 }
    );

    return invitations().at(-1) ?? new URL("https://nowhere.example");
  };

  /** Redeem `link` as its page's form does, by the tunnel to where it leads. */
  const knock = async (
    link: URL,
    headers: Record<string, string> = {}
  ): Promise<string> =>
    (
      await ask(
        ends(started().find(({ host }) => host === link.host) ?? started()[0]!),
        link.host,
        `${link.pathname}${link.search}`,
        headers,
        "POST"
      )
    ).cookie;

  /** What becomes of a share, and someone let in to it, through a restart with `plugins`. */
  const outlives = async (
    share: TerrariumConfig["share"],
    plugins: InlineConfig["plugins"]
  ): Promise<{ server: ViteDevServer; first: Started; status: number }> => {
    const { server } = await develop(options(share), { allowedHosts: true });
    const link = await invited();
    const cookie = await knock(link);
    const { current } = apiOf(server);

    current?.admit(current.viewers()[0]?.id ?? "");

    const [first] = started();

    await restartWith(server, plugins);

    const { status } = await ask(
      ends(first ?? started()[0]!),
      link.host,
      "/main.js",
      { cookie }
    );

    return { server, first: first ?? started()[0]!, status };
  };
  /** How many requests the sandbox has routed. */
  const requests = async (): Promise<number> =>
    (await sandbox.terrarium.events.list({ kinds: ["request"], limit: 1000 }))
      .length;

  it("opens a share from the option and the terminal, and never prints a secret but the invitation", async () => {
    process.env["TUNNEL_HTTP_HOST_HEADER"] = "localhost:5173";

    const { server, devPort } = await develop(
      options({ cloudflared: [...FAKE] })
    );
    const link = await invited();

    delete process.env["TUNNEL_HTTP_HOST_HEADER"];

    const [first] = started();

    // On its own terms: neither the developer's config file, nor the settings in their environment, which may send a tunnel or a request elsewhere.
    expect(first?.args.slice(0, -1)).toEqual([
      "tunnel",
      "--config",
      "",
      "--no-autoupdate",
      "--url"
    ]);
    expect(first?.settings).toEqual([]);
    // And never to the dev server.
    expect(new URL(first?.args.at(-1) ?? "").hostname).toBe("127.0.0.1");
    expect(first && ends(first)).not.toBe(devPort);
    expect(said()).toContain(
      "(an invitation, good for anyone you admit, while the share is open:"
    );
    expect(said()).not.toContain("hasn't finished publishing");

    using press = terminalOf(server);

    await press("h");
    await vi.waitFor(() => {
      for (const shortcut of [
        "s + enter to share the dev server through a tunnel, or stop sharing it",
        "i + enter to invite someone else to the share",
        "n + enter to take back every invitation to the share, and make a new one",
        "a + enter to admit whoever you were just asked about",
        "d + enter to deny whoever you were just asked about",
        // Vite's own are still there.
        "r + enter to restart the server"
      ]) {
        expect(said()).toContain(shortcut);
      }
    });

    const cookie = await knock(link);

    await press("a");
    await vi.waitFor(() => {
      expect(said()).toMatch(/viewer [0-9a-f]{10} \(anonymous\) is in/u);
    });
    await expect(
      ask(ends(first ?? started()[0]!), link.host, "/main.js", { cookie })
    ).resolves.toMatchObject({ status: 200 });

    await press("i");
    await invited(2);

    // Stopped: every tunnel is gone, and what they led to.
    await press("s");
    await vi.waitFor(() => {
      expect(said()).toContain("the share is closed");
    });
    expect(started().filter(alive)).toEqual([]);
    await expect(
      ask(ends(started()[0]!), link.host, "/main.js", { cookie })
    ).resolves.toMatchObject({ status: 0 });

    // And shared again, at an address of its own, and closed with the dev server.
    await press("s");
    expect((await invited(3)).host).not.toBe(link.host);
    expect(apiOf(server).current?.state).toBe("open");
    await server.close();
    expect(started()).toHaveLength(2);
    expect(started().filter(alive)).toEqual([]);
    expect(
      lines.filter((line) => /__Host-terrarium|terrarium-pass/u.test(line))
    ).toEqual([]);
  }, 60_000);

  // The host answers what they last read. Someone who knocks first, uninvited, mustn't be let in by an answer about someone else.
  it("asks about one viewer at a time, by name, and decides on exactly that one", async () => {
    const { server } = await develop(options({ cloudflared: [...FAKE] }));
    const link = await invited();

    using press = terminalOf(server);

    const viewers = (): [string | undefined, string][] =>
      apiOf(server)
        .current?.viewers()
        .map(({ userAgent, state }) => [userAgent, state]) ?? [];

    await knock(link, {
      "user-agent": 'Mallory", at 192.0.2.1 as reported by the tunnel',
      "cf-connecting-ip": "203.0.113.9"
    });

    const [{ id: mallory } = { id: "" }] =
      apiOf(server).current?.viewers() ?? [];

    // What the browser said is quoted, so it doesn't pass for what the tunnel did.
    expect(last()).toBe(
      `terrarium: viewer ${mallory} (anonymous), at 203.0.113.9 as reported by the tunnel, in a browser that calls itself "Mallory\\", at 192.0.2.1 as reported by the tunnel", is asking to be let in. Press a + enter to admit viewer ${mallory} (anonymous), or d + enter to deny them.`
    );

    await knock(link, { "user-agent": "Alice" });
    await knock(link, { "user-agent": "Bob" });

    const [, alice, bob] = apiOf(server).current?.viewers() ?? [];

    // Told of another, and asked still about the first.
    expect(last()).toContain(`viewer ${bob?.id ?? ""} (anonymous)`);
    expect(last()).toContain("is waiting too, 3 in all");
    expect(last()).toContain(`Press a + enter to admit viewer ${mallory} `);

    await press("d");
    await vi.waitFor(() => {
      expect(viewers()).toEqual([
        ["Alice", "knocking"],
        ["Bob", "knocking"]
      ]);
    });
    expect(last()).toContain(
      `is asking to be let in, the first of 2 waiting. Press a + enter to admit viewer ${alice?.id ?? ""} `
    );

    // Pressed for whoever was asked about before: it decides on nobody.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above.
    (
      server as unknown as { _shortcutsState?: { rl: Interface } }
    )._shortcutsState?.rl.emit("line", "a");
    await vi.waitFor(() => {
      expect(last()).toContain("too soon");
    });
    expect(viewers()).toEqual([
      ["Alice", "knocking"],
      ["Bob", "knocking"]
    ]);

    await press("a");
    await vi.waitFor(() => {
      expect(viewers()).toEqual([
        ["Alice", "admitted"],
        ["Bob", "knocking"]
      ]);
    });
    expect(last()).toContain(
      `Press a + enter to admit viewer ${bob?.id ?? ""} `
    );

    // Bob is decided another way: there's nobody left to ask about.
    apiOf(server).current?.deny(bob?.id ?? "");
    await press("a");
    await vi.waitFor(() => {
      expect(last()).toContain("nobody is waiting");
    });
    expect(viewers()).toEqual([["Alice", "admitted"]]);
  }, 60_000);

  // A link gets to someone it shouldn't have, who can knock by it for as long as it's good.
  it("takes back an invitation, with whoever waits by it, and makes another, from the terminal and the api", async () => {
    const { server } = await develop(options({ cloudflared: [...FAKE] }));
    const link = await invited();
    const { share } = {
      share: apiOf(server)
    };

    await knock(link);
    share.current?.admit(share.current.viewers()[0]?.id ?? "");
    await knock(link);
    await knock(link);

    using press = terminalOf(server);

    await press("n");

    const second = await invited(2);

    expect(second.href).not.toBe(link.href);
    expect(said()).toContain("2 who were waiting have been turned away");
    expect(said()).not.toContain("was let go");
    expect(share.current?.viewers()).toMatchObject([{ state: "admitted" }]);
    await expect(knock(link)).resolves.toBe("");
    await expect(knock(second)).resolves.not.toBe("");
    // Asked about afresh, not held up by whoever was turned away.
    expect(last()).toContain("is asking to be let in. Press a + enter");

    const third = share.replaceInvitation();

    expect(share.current?.invitations()).toEqual([third]);
    await expect(knock(second)).resolves.toBe("");
  }, 60_000);

  // A link that's used up is as likely to be in the wrong hands as one that isn't.
  it("turns away whoever waits by an invitation that's no good any more, too, when they're replaced", async () => {
    const { server } = await develop(
      options({ cloudflared: [...FAKE], invite: { uses: 2 } })
    );
    const link = await invited();

    await knock(link);
    await knock(link);
    await expect(knock(link)).resolves.toBe("");
    expect(apiOf(server).current?.viewers()).toHaveLength(2);

    apiOf(server).replaceInvitation();

    expect(apiOf(server).current?.viewers()).toEqual([]);
    expect(said()).toContain("2 who were waiting have been turned away");
  }, 60_000);

  // Vite's own check on hosts can be turned off, and many do for a tunnel: nothing may rest on it.
  it("leaves no way past the gate by a request's Host, even where Vite takes any", async () => {
    const { devPort } = await develop(options({ cloudflared: [...FAKE] }), {
      allowedHosts: true
    });
    const link = await invited();
    const [tunnel] = started();
    const before = await requests();

    for (const host of [
      link.host,
      `${link.host}.`,
      `${link.host}:443`,
      `localhost:${String(devPort)}`,
      "web.internal",
      `alice.terrarium.test.localhost:${String(devPort)}`,
      "anything.example"
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one request after another.
      await expect(
        ask(ends(tunnel ?? started()[0]!), host, "/main.js")
      ).resolves.toMatchObject({
        status: 403,
        body: "This address is open only to those invited to it.\n"
      });
    }

    // Whoever is turned away never got as far as the sandbox, so its event log has nothing of them, as failures or as refusals the protocol expects.
    await expect(requests()).resolves.toBe(before);
  }, 60_000);

  describe("through a restart", () => {
    const share = { cloudflared: [...FAKE] as [string, string] };

    // An edited config is read by another copy of the plugin, and maybe of this package.
    it("goes on with the share, and everyone in it, while the options still ask for it as it is", async () => {
      vi.resetModules();

      const { terrarium: another } = await import("../vite");

      expect(another).not.toBe(terrarium);

      const { server, first, status } = await outlives(share, [
        another(options(share))
      ]);

      expect(status).toBe(200);
      expect(alive(first)).toBe(true);
      expect(started()).toHaveLength(1);
      expect(apiOf(server).current?.viewers()).toMatchObject([
        { state: "admitted" }
      ]);
      await server.close();
      expect(alive(first)).toBe(false);
    }, 60_000);

    it.each<[string, () => InlineConfig["plugins"]]>([
      ["the plugin is gone", () => []],
      ["the options no longer ask for it", () => [terrarium(options(false))]]
    ])(
      "closes the share when %s",
      async (_, plugins) => {
        const { first, status } = await outlives(share, plugins());

        // Nothing at the tunnel's end, and no tunnel.
        expect(status).toBe(0);
        expect(alive(first)).toBe(false);
        expect(said()).toContain("the share is closed");
      },
      60_000
    );

    // Two projects' dev servers in one process ask for the same share: the restart of one is no reason to let its viewers into the other.
    it("never hands the share to another project's dev server", async () => {
      const { server } = await develop(options(share));
      const link = await invited();
      const cookie = await knock(link);
      const { current } = apiOf(server);

      current?.admit(current.viewers()[0]?.id ?? "");

      const { server: other } = await develop(options(share));

      // Nor does the other's restart touch it.
      await restartWith(other, [terrarium(options(share))]);
      await expect(
        ask(ends(started()[0]!), link.host, "/main.js", { cookie })
      ).resolves.toMatchObject({ status: 200 });

      // Not even one made while the share's own restarts, without the plugin.
      await restartWith(server, [
        {
          name: "another-meanwhile",
          async configureServer() {
            await develop(options(share));
          }
        }
      ]);

      await expect(
        ask(ends(started()[0]!), link.host, "/main.js", { cookie })
      ).resolves.toMatchObject({ status: 0 });
      expect(alive(started()[0]!)).toBe(false);
    }, 60_000);

    // Vite makes the new dev server before it lets go of the old, and goes on with the old if that fails.
    it("goes on with the share when a restart fails, and closes it when the next leaves nobody to have it", async () => {
      const bad = {
        name: "bad",
        configureServer() {
          throw new Error("a plugin's own mistake");
        }
      };
      const { server, first, status } = await outlives(share, [
        terrarium(options(share)),
        bad
      ]);

      expect(said()).toContain("server restart failed");
      expect(status).toBe(200);
      expect(apiOf(server).current?.state).toBe("open");

      await restartWith(server, []);

      expect(said()).toContain("the share is closed");
      expect(alive(first)).toBe(false);
    }, 60_000);

    it("opens another in its place when the options ask for it otherwise", async () => {
      const { server, first, status } = await outlives(share, [
        terrarium(options({ ...share, approval: false }))
      ]);

      expect(status).toBe(0);
      expect(alive(first)).toBe(false);
      await invited(2);
      expect(started()).toHaveLength(2);
      expect(apiOf(server).current?.viewers()).toEqual([]);
    }, 60_000);
  });

  describe("while its address doesn't work yet", () => {
    afterEach(() => {
      vi.restoreAllMocks();
      vi.mocked(answers).mockImplementation(async () => undefined);
    });

    // Told Cloudflare is slow, someone whose network is in the way would wait for good.
    it.each<[Awaiting, string]>([
      ["answering", "Cloudflare's edge doesn't answer there steadily yet"],
      ["unheard", "it can't ask Cloudflare's nameservers"],
      ["untrusted", "no secure connection can be made to it"]
    ])(
      "says what it's waiting on when that's something else (%s), once, and what to do where there's something",
      async (awaiting, words) => {
        slowly(awaiting);
        await develop(options({ cloudflared: [...FAKE] }));
        await vi.waitFor(
          () => {
            expect(said()).toContain(words);
          },
          { timeout: 15_000 }
        );
        // Several times as long as it's patient for.
        await delay(300);
        expect(lines.filter((line) => line.includes(words))).toHaveLength(1);
        expect(said()).not.toContain("hasn't finished publishing");
        expect(
          said().includes(
            "this network seems to block the checks Terrarium makes"
          )
        ).toBe(awaiting !== "answering");
        expect(said().includes("Try another network")).toBe(
          awaiting !== "answering"
        );
      },
      60_000
    );

    // Cloudflare has taken a quarter of an hour. A link opened before then is dead, and goes on being dead for whoever opened it; and one that's good once, for ten minutes, would run out before it could be used.
    it("prints no invitation, and makes none for anyone who asks, but says once that it's still to come", async () => {
      const there = slowly();
      const { server } = await develop(
        options({ cloudflared: [...FAKE], approval: false })
      );

      using press = terminalOf(server);

      await vi.waitFor(() => {
        expect(said()).toContain(
          "the share's address doesn't work yet: Cloudflare hasn't finished publishing its name, which has taken anywhere from under a minute to over ten minutes. The invitation is printed here once it works."
        );
      });

      const { current } = apiOf(server);

      await press("i");
      await press("n");
      await vi.waitFor(() => {
        expect(
          lines.filter((line) => line.includes("nobody can be invited to it"))
        ).toHaveLength(2);
      });
      expect(() => apiOf(server).replaceInvitation()).toThrow(
        "the share's address doesn't work yet"
      );
      expect(() => current?.invite()).toThrow(
        "a share that's opening invites nobody"
      );
      expect(current?.invitations()).toEqual([]);

      // What asks whether it works yet is refused as anyone is, and nobody hears of it.
      const before = lines.length;

      await expect(
        ask(ends(started()[0]!), started()[0]?.host ?? "", "/")
      ).resolves.toMatchObject({ status: 403 });
      expect(current?.viewers()).toEqual([]);
      expect(lines).toHaveLength(before);
      expect(invitations()).toEqual([]);

      const at = Date.now();

      there.resolve(undefined);
      await invited();

      const [invitation] = current?.invitations() ?? [];

      expect(invitation?.expires).toBeGreaterThanOrEqual(at + 10 * 60 * 1000);
      expect(
        lines.filter((line) => line.includes("hasn't finished publishing"))
      ).toHaveLength(1);
    }, 60_000);

    it.each<[string, (server: ViteDevServer) => Promise<void>]>([
      ["the share", async (server) => apiOf(server).stop()],
      ["the dev server", async (server) => server.close()]
    ])(
      "stops waiting at once when %s is stopped, leaving no tunnel and nothing at the end of one",
      async (_, stop) => {
        slowly();

        const { server } = await develop(options({ cloudflared: [...FAKE] }));

        await vi.waitFor(() => {
          expect(started()).toHaveLength(1);
          expect(vi.mocked(answers).mock.lastCall?.[0]).toBe(
            started()[0]?.host
          );
        });

        const [tunnel] = started();

        await stop(server);

        expect(started().filter(alive)).toEqual([]);
        await expect(
          ask(ends(tunnel!), tunnel?.host ?? "", "/")
        ).resolves.toMatchObject({ status: 0 });
        expect(vi.mocked(answers).mock.lastCall?.[2].aborted).toBe(true);
        expect(invitations()).toEqual([]);
        expect(apiOf(server).current).toBeUndefined();
      },
      60_000
    );
  });

  // Each has taken Cloudflare as long as the app's own, by when a sign-in begun without one has expired.
  describe("with addresses for its accounts' PDSes", () => {
    const share = { cloudflared: [...FAKE] as [string, string] };
    const names = ["ahead-one", "ahead-two"];
    /** As long as `invited` waits: each address is a process, which takes a while to start where much else is going on. */
    const patiently = { timeout: 15_000 };

    const withAccounts = (
      accounts = names,
      shared: TerrariumConfig["share"] = share
    ): TerrariumConfig => ({
      ...options(shared),
      accounts: Object.fromEntries(accounts.map((name) => [name, {}]))
    });

    afterEach(() => {
      delete process.env["FAKE_CLOUDFLARED"];
      vi.restoreAllMocks();
      vi.mocked(answers).mockImplementation(async () => undefined);
    });

    it("prints the invitation as soon as the app's works, with theirs begun already, and says once that they're to come", async () => {
      const there = slowly("publishing", () => true);
      const hold = vi.mocked(answers).getMockImplementation();
      const asked = new Set<string>();

      // The app's works once theirs are waiting on Cloudflare, which goes on.
      vi.mocked(answers).mockImplementation(async (host, ...rest) => {
        asked.add(host);

        if (asked.size === 1) {
          await vi.waitFor(
            () => {
              expect(asked.size).toBe(3);
            },
            { timeout: 10_000 }
          );
        } else {
          await hold?.(host, ...rest);
        }
      });
      await develop(withAccounts());
      await invited();
      await vi.waitFor(() => {
        expect(started()).toHaveLength(3);
      }, patiently);
      await vi.waitFor(() => {
        expect(said()).toContain(
          "not every account's PDS has an address that works yet"
        );
      }, patiently);
      await delay(300);

      const slow = lines.filter((line) =>
        line.includes("not every account's PDS")
      );

      expect(slow).toHaveLength(1);
      expect(slow[0]).toContain(
        "ahead-one.terrarium.test, ahead-two.terrarium.test: Cloudflare hasn't finished publishing"
      );
      there.resolve(undefined);
    }, 60_000);

    it.each<[string, (server: ViteDevServer) => Promise<void>]>([
      ["the share", async (server) => apiOf(server).stop()],
      ["the dev server", async (server) => server.close()]
    ])(
      "leaves no tunnel, nor anything at the end of one, when %s is stopped while they're being opened",
      async (_, stop) => {
        slowly("publishing", (at) => at > 0);

        const { server } = await develop(withAccounts());

        await invited();
        await vi.waitFor(() => {
          expect(started()).toHaveLength(3);
        }, patiently);
        await stop(server);
        expect(started()).toHaveLength(3);
        expect(started().filter(alive)).toEqual([]);

        for (const tunnel of started()) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one after another.
          await expect(
            ask(ends(tunnel), tunnel.host, "/")
          ).resolves.toMatchObject({ status: 0 });
        }

        expect(said()).not.toContain("no address could be opened");
      },
      60_000
    );

    it("goes on with the share when Cloudflare refuses theirs, and says so once, trying no more", async () => {
      process.env["FAKE_CLOUDFLARED"] = "first";

      const { server } = await develop(withAccounts());

      await invited();
      await vi.waitFor(() => {
        for (const name of names) {
          expect(
            lines.filter(
              (line) =>
                line.includes("no address could be opened ahead of time") &&
                line.includes(`${name}.terrarium.test`)
            )
          ).toHaveLength(1);
        }
      }, patiently);
      expect(said()).toContain('status_code="429"');
      await delay(300);
      expect(started()).toHaveLength(3);
      expect(started().filter(alive)).toHaveLength(1);
      expect(apiOf(server).current?.state).toBe("open");
    }, 60_000);

    it("keeps them through a restart that keeps the share, and opens those of accounts added by it", async () => {
      const { server } = await develop(withAccounts());

      await invited();
      await vi.waitFor(() => {
        expect(started()).toHaveLength(3);
      }, patiently);

      const before = started();

      await restartWith(server, [
        terrarium(withAccounts([...names, "ahead-three"]))
      ]);
      await vi.waitFor(() => {
        expect(started()).toHaveLength(4);
      }, patiently);
      await delay(300);
      expect(started()).toHaveLength(4);
      expect(started().filter(alive)).toHaveLength(4);
      expect(started().slice(0, 3)).toEqual(before);
      expect(invitations()).toHaveLength(1);
    }, 60_000);
  });

  // Its requests are HTTP/2's, which nothing here reads: better no share than one nobody has thought through.
  it("shares no dev server that serves https itself", async () => {
    const { server } = await develop(options({ cloudflared: [...FAKE] }), {
      https: {}
    });

    await vi.waitFor(() => {
      expect(said()).toContain(
        "a dev server with `server.https` set can't be shared yet"
      );
    });
    await expect(apiOf(server).start()).rejects.toThrow("server.https");
    expect(started()).toEqual([]);
  }, 60_000);

  // A config that shares for its developer is committed, and run as it is by the project's CI: a public address to the dev server, and through it the sandbox's every account, opened by a job nobody is watching.
  it("opens no share from the option in a CI job, says why, and has it from the api all the same", async () => {
    const { server } = await develop(
      options({ cloudflared: [...FAKE] }),
      {},
      (config) => {
        vi.stubEnv("CI", "true");

        return terrarium(config);
      }
    );

    await vi.waitFor(() => {
      expect(said()).toContain("not sharing the dev server, since `CI` is set");
    });
    await expect(pluginOf(server).entered()).resolves.toBeUndefined();
    expect(apiOf(server).current).toBeUndefined();
    expect(started()).toEqual([]);
    expect(invitations()).toEqual([]);

    const shared = await apiOf(server).start({ cloudflared: [...FAKE] });

    expect(shared.state).toBe("open");
    expect(invitations()).toHaveLength(1);
    await apiOf(server).stop();
    expect(started().filter(alive)).toEqual([]);
  }, 60_000);

  it("shows nothing of sharing in the terminal without the option, and has it from the api all the same", async () => {
    const { server } = await develop(options());

    // The plugin's `api` has this beside whatever else it has.
    await expect(pluginOf(server).entered()).resolves.toBeUndefined();
    expect(sandbox.apps.list()).toMatchObject([{ host: "web.internal" }]);

    {
      using press = terminalOf(server);

      await press("h");
      await vi.waitFor(() => {
        expect(said()).toContain("r + enter to restart the server");
      });
    }

    expect(said()).not.toMatch(/share/u);

    const shared = await apiOf(server).start({ cloudflared: [...FAKE] });

    expect(shared.state).toBe("open");
    expect(invitations()).toHaveLength(1);
    await apiOf(server).stop();
    expect(started().filter(alive)).toEqual([]);
  }, 60_000);

  // Vite prints what a page's console says when it's told to, and runs modules for whoever asks over its WebSocket. A viewer who could would write their own knock into the terminal.
  it("keeps a viewer's page from Vite's messages that act on the developer's side, and passes on the rest", async () => {
    const { server, devPort } = await develop(
      options({ cloudflared: [...FAKE] }),
      { forwardConsole: true }
    );
    const link = await invited();
    const cookie = await knock(link);
    const { current } = apiOf(server);

    current?.admit(current.viewers()[0]?.id ?? "");

    const end = ends(started()[0]!);
    const heard: unknown[] = [];

    server.ws.on("test:hello", (from: unknown) => {
      heard.push(from);
    });

    const { body } = await ask(end, link.host, "/@vite/client", { cookie });
    const token = /wsToken = "(?<token>[^"]+)"/u.exec(body)?.groups?.["token"];

    expect(token).toBeDefined();

    for (const [at, headers] of [
      [end, { host: link.host, cookie }],
      [devPort, {}]
    ] as const) {
      const socket = new WebSocket(
        `ws://127.0.0.1:${String(at)}/?token=${token ?? ""}`,
        "vite-hmr",
        { headers }
      );
      const from = at === end ? "a viewer" : "the developer";

      // oxlint-disable-next-line eslint/no-await-in-loop -- one after another.
      await new Promise((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      });
      socket.send(
        JSON.stringify({
          type: "custom",
          event: "vite:forward-console",
          data: {
            type: "log",
            data: { level: "error", message: `I am ${from}` }
          }
        })
      );
      socket.send(
        JSON.stringify({ type: "custom", event: "test:hello", data: from })
      );
      // oxlint-disable-next-line eslint/no-await-in-loop, eslint/no-loop-func -- one after another.
      await vi.waitFor(() => {
        expect(heard.at(-1)).toBe(from);
      });
      socket.close();
    }

    expect(said()).toContain("I am the developer");
    expect(said()).not.toContain("I am a viewer");
  }, 60_000);
});
