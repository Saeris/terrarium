import { execFileSync, fork, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import { rootCertificates } from "node:tls";
import { fileURLToPath } from "node:url";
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
import { proxyOf } from "../browser";
import { run, type RunOptions } from "../run";
import { startServer, type Server } from "../server";
import { PROCESS_HOOK_MS } from "./hooks";
import { sandboxPorts } from "./ports";

/**
 * A suite that isn't Node's has nothing preloaded into it, so `terrarium run` can give it only what's in its environment: where the sandbox is, and with `--proxy` what makes curl, Python and Go ask the sandbox at the network's own addresses, as the app does in production, with no option of their own. Whether they do is theirs to say, so where one is on this machine it's asked, and where it isn't its tests are skipped by name.
 */

const REGISTER = new URL("../../dist/register.mjs", import.meta.url);
const CLI = fileURLToPath(new URL("../../dist/cli.mjs", import.meta.url));
const WINDOWS = process.platform === "win32";

/** A Go program is compiled first, `net/http` and all. */
const BUILD_MS = 180_000;

/** Every variable a program may take its proxy or its trust from, and the sandbox's own. */
const RELEVANT = /proxy|cert|_ca_|^terrarium_/iu;

/** What a command is given: its environment, and what's in the files it's told to trust. */
interface Given {
  env: Record<string, string>;
  bundle: string | null;
  ca: string | null;
}

/** Writes down what it's given, for as long as the files are there to read. */
const LOOK = `
import { readFileSync, writeFileSync } from "node:fs";
const { SSL_CERT_FILE: bundle, TERRARIUM_CA_FILE: ca } = process.env;
const read = (file) => (file ? readFileSync(file, "utf8") : null);
writeFileSync(process.argv[2], JSON.stringify({ env: process.env, bundle: read(bundle), ca: read(ca) }));
if (process.argv[3] === "stay") setTimeout(() => {}, 120_000);
`;

/** Asks at each of the addresses it's given, and says what answered. */
const ASK = `
import { writeFileSync } from "node:fs";
const { TERRARIUM_PLC_URL: plc, TERRARIUM_JETSTREAM_URL: jetstream, TERRARIUM_PROXY_URL: proxy } = process.env;
const socket = new WebSocket(jetstream);
const opened = await new Promise((resolve) => { socket.onopen = () => resolve(true); socket.onerror = () => resolve(false); });
socket.close();
writeFileSync(process.argv[2], JSON.stringify({ plc: (await fetch(plc + "/_health")).status, jetstream: opened, proxy: await (await fetch(proxy + "/ca.pem")).text() }));
`;

const PYTHON = `
import sys, urllib.request
with urllib.request.urlopen(sys.argv[1], timeout=30) as answer:
    open(sys.argv[2], "wb").write(answer.read())
`;

const GO = `package main

import (
	"io"
	"log"
	"net/http"
	"os"
)

func main() {
	answer, err := http.Get(os.Args[1])
	if err != nil {
		log.Fatal(err)
	}
	body, err := io.ReadAll(answer.Body)
	if err != nil || answer.StatusCode != 200 {
		log.Fatal(answer.Status, err)
	}
	if err := os.WriteFile(os.Args[2], body, 0o600); err != nil {
		log.Fatal(err)
	}
}
`;

/** The first program on `PATH` by one of these names whose version is one that will do, and its version. */
const find = (
  names: readonly string[],
  asked: string,
  suits: RegExp
): { path: string; version: string } | undefined => {
  for (const name of names) {
    for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
      const path = join(dir, WINDOWS ? `${name}.exe` : name);

      if (dir !== "" && existsSync(path)) {
        const { status, stdout } = spawnSync(path, [asked], {
          encoding: "utf8"
        });

        if (status === 0 && suits.test(stdout)) {
          return { path, version: stdout.split(/\r?\n/u)[0] ?? "" };
        }
      }
    }
  }

  return undefined;
};

type Client = "curl" | "python" | "go";

/** Each client's program, or why there's none to ask. */
const FOUND = {
  // Windows's own curl trusts what Windows does, and nothing in its environment: its TLS is Schannel's, named outside the brackets that list what it could use instead.
  curl: find(["curl"], "--version", /^curl (?!.* Schannel)/u),
  python: find(["python3", "python"], "--version", /^Python 3/u),
  go: find(["go"], "version", /^go version/u)
} as const;
const CLIENTS: readonly Client[] = ["curl", "python", "go"];

/** `terrarium run`, in this process, with the preload as it's built. */
const running = async (
  command: string,
  options: Omit<RunOptions, "command">
): Promise<number> => run({ command, register: REGISTER, ...options });

describe(
  "what terrarium run gives a command that isn't Node",
  {
    timeout: PROCESS_HOOK_MS
  },
  () => {
    let dir: string;
    let out: string;
    let runs = 0;
    /** One whose proxy sends what isn't the sandbox's on, with an account, and one whose proxy refuses it. */
    let open: Server;
    let refusing: Server;

    beforeAll(async () => {
      for (const built of [fileURLToPath(REGISTER), CLI]) {
        if (!existsSync(built)) {
          throw new Error(`${built} is missing: build with \`vp pack\` first.`);
        }
      }

      // Said, since a run that skips a client looks the same from outside as one that asked it.
      process.stdout.write(
        `${CLIENTS.map((client) => `real client ${client}: ${FOUND[client] ? `${FOUND[client].version} (${FOUND[client].path})` : "not found, so its tests are skipped"}`).join("\n")}\n`
      );

      dir = await mkdtemp(join(tmpdir(), "terrarium-run-proxy-"));
      await Promise.all([
        writeFile(join(dir, "look.mjs"), LOOK),
        writeFile(join(dir, "ask.mjs"), ASK),
        writeFile(join(dir, "get.py"), PYTHON),
        writeFile(join(dir, "get.go"), GO)
      ]);

      if (FOUND.go) {
        execFileSync(FOUND.go.path, ["build", "-o", "get.exe", "get.go"], {
          cwd: dir
        });
      }

      open = await startServer(await sandboxPorts());
      refusing = await startServer({
        ...(await sandboxPorts()),
        unowned: "refuse"
      });
      await open.terrarium.createAccount({ name: "alice" });
    }, BUILD_MS);

    // As on a developer's machine, with nothing of its own: what this one is set up with isn't what's tested.
    beforeEach(() => {
      out = join(dir, `out-${String(runs++)}`);
      vi.stubEnv("CI", undefined);

      for (const name of Object.keys(process.env)) {
        if (RELEVANT.test(name)) {
          vi.stubEnv(name, undefined);
        }
      }
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    afterAll(async () => {
      await open.close();
      await refusing.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 10 });
    }, PROCESS_HOOK_MS);

    const script = (name: string, ...args: readonly string[]): string =>
      `node "${join(dir, name)}" "${out}" ${args.join(" ")}`;
    const given = async (): Promise<Given> =>
      JSON.parse(await readFile(out, "utf8")) as Given;

    /** The command that has a client ask for `url` and keep the answer in `out`, failing for any but a 200. `-q` keeps curl to its own defaults, whatever this machine's say. */
    const asking = (client: Client, url: string): string =>
      ({
        curl: `"${FOUND.curl?.path ?? ""}" -q -sS -f -o "${out}" "${url}"`,
        python: `"${FOUND.python?.path ?? ""}" "${join(dir, "get.py")}" "${url}" "${out}"`,
        go: `"${join(dir, "get.exe")}" "${url}" "${out}"`
      })[client];

    describe.for(CLIENTS)("%s, with --proxy", (client) => {
      beforeEach(({ skip }) => {
        skip(
          FOUND[client] === undefined,
          `there's no ${client} on this machine`
        );
      });

      // The whole of what's asked for: the suite's own code, with the addresses the app has in production and nothing about a sandbox.
      it("asks the sandbox at the network's addresses, trusting it, with no option of its own", async () => {
        const did = open.terrarium.account("alice")?.did ?? "";

        for (const url of [
          `https://plc.directory/${did}`,
          `https://alice.terrarium.test/xrpc/com.atproto.repo.describeRepo?repo=${did}`
        ]) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- both answers go in the one file.
          const code = await running(asking(client, url), {
            url: open.url,
            proxy: true
          });

          expect(code).toBe(0);
          // oxlint-disable-next-line eslint/no-await-in-loop -- see above.
          await expect(readFile(out, "utf8")).resolves.toContain(did);
        }
      });

      // The suite talks to the control API and the local ports as well, which the proxy of a sandbox that refuses would refuse.
      it("still reaches the sandbox's local ports, which the proxy doesn't carry", async () => {
        const code = await running(
          asking(client, `${refusing.plcUrl}/_health`),
          {
            url: refusing.url,
            proxy: true,
            unowned: "refuse"
          }
        );

        expect(code).toBe(0);
      });

      // What `--unowned refuse` promises: a test that reaches for the real network fails, rather than passing by luck.
      it("is refused anywhere else with --unowned refuse", async () => {
        const mark = refusing.terrarium.events.mark(client);
        const code = await running(asking(client, "https://outside.example/"), {
          url: refusing.url,
          proxy: true,
          unowned: "refuse"
        });
        const asked = await refusing.terrarium.events.list({
          since: mark.seq,
          kinds: ["request"]
        });

        expect(code).not.toBe(0);
        expect(existsSync(out)).toBe(false);
        expect(asked).toMatchObject([
          { to: "refused", data: { url: "https://outside.example:443" } }
        ]);
      });
    });

    // The log says what the proxy meant to do. This says what arrived: nothing.
    it.skipIf(process.platform === "darwin")(
      "lets nothing arrive outside from curl with --unowned refuse, where without it it does",
      async ({ skip }) => {
        skip(FOUND.curl === undefined, "there's no curl on this machine");

        let arrived = 0;
        // This machine's, but not at an address the proxy is left out for (macOS has only the one).
        const outside = createServer((_, response) => {
          response.end("outside");
        });

        outside.on("connection", () => {
          arrived += 1;
        });
        outside.listen(0, "127.0.0.2");
        await once(outside, "listening");

        const address = outside.address();
        const url = `http://127.0.0.2:${String(typeof address === "object" ? address?.port : "")}/`;

        try {
          const refused = await running(asking("curl", url), {
            url: refusing.url,
            proxy: true,
            unowned: "refuse"
          });

          expect(refused).not.toBe(0);
          expect(arrived).toBe(0);
          await expect(
            running(asking("curl", url), { url: open.url, proxy: true })
          ).resolves.toBe(0);
          expect(arrived).toBe(1);
        } finally {
          outside.close();
        }
      }
    );

    // Most of these variables replace what a program trusts. Given the sandbox's authority alone, it would trust no other HTTPS host, nor a company's own that its environment named.
    it("adds the sandbox to what was trusted and kept off a proxy already, rather than replacing it", async () => {
      const company = join(dir, "company.pem");

      await writeFile(company, "the company's certificate");
      vi.stubEnv("REQUESTS_CA_BUNDLE", company);
      vi.stubEnv("NO_PROXY", "db.company.example, localhost");

      await running(script("look.mjs"), { url: open.url, proxy: true });

      const { env, bundle, ca } = await given();
      const trusted = bundle ?? "";

      expect(ca).toBe(open.proxy.ca);
      expect(trusted).toContain(open.proxy.ca.trim());
      expect(trusted).toContain("the company's certificate");
      expect(
        rootCertificates.filter((root) => !trusted.includes(root))
      ).toEqual([]);
      // Whichever a program prefers, it's this one.
      expect(env["CURL_CA_BUNDLE"]).toBe(env["SSL_CERT_FILE"]);
      expect(env["REQUESTS_CA_BUNDLE"]).toBe(env["SSL_CERT_FILE"]);
      expect(env["NODE_EXTRA_CA_CERTS"]).toBe(env["SSL_CERT_FILE"]);
      expect(env["NO_PROXY"]).toBe(
        "localhost,127.0.0.1,::1,db.company.example"
      );
    });

    // A host the environment keeps off every proxy would be one the refusal never sees.
    it("keeps no way past the proxy with --unowned refuse", async () => {
      vi.stubEnv("NO_PROXY", "db.company.example");
      await running(script("look.mjs"), {
        url: refusing.url,
        proxy: true,
        unowned: "refuse"
      });

      expect((await given()).env["NO_PROXY"]).toBe("localhost,127.0.0.1,::1");
    });

    it("doesn't start the command without certificates its environment names", async () => {
      vi.stubEnv("SSL_CERT_FILE", join(dir, "gone.pem"));

      await expect(
        running(script("look.mjs"), { url: open.url, proxy: true })
      ).rejects.toThrow(/^SSL_CERT_FILE names .*gone\.pem/u);
      expect(existsSync(out)).toBe(false);
    });

    // A self-hosted runner keeps what each job leaves.
    it.for([
      { ends: "with its command", args: [], timeout: undefined, code: 0 },
      { ends: "at its time limit", args: ["stay"], timeout: 12_000, code: 124 }
    ])(
      "leaves none of its files when it ends $ends",
      async ({ args, timeout, code }) => {
        await expect(
          running(script("look.mjs", ...args), {
            url: open.url,
            proxy: true,
            timeout
          })
        ).resolves.toBe(code);

        const { env, ca } = await given();

        expect(ca).not.toBeNull();
        expect(existsSync(env["TERRARIUM_CA_FILE"] ?? "")).toBe(false);
        expect(existsSync(env["SSL_CERT_FILE"] ?? "")).toBe(false);
      }
    );

    // Told it can't leave the sandbox, a suite that can is worse than one that doesn't run: it passes.
    it("doesn't start the command on a sandbox whose proxy won't refuse, and says why", async () => {
      await expect(
        running(script("look.mjs"), {
          url: open.url,
          proxy: true,
          unowned: "refuse",
          accounts: { stranger: {} }
        })
      ).rejects.toThrow(
        `The sandbox at ${open.url}, which this run didn't start, has a proxy that sends what the sandbox doesn't own to the network`
      );
      expect(existsSync(out)).toBe(false);
      expect(open.terrarium.account("stranger")).toBeUndefined();
    });

    // A program that takes its proxy from the environment, and not the certificates, would fail at every address of the sandbox's.
    it("sets no proxy unless it's asked to", async () => {
      await running(script("look.mjs"), { url: open.url });

      const { env } = await given();

      expect(
        Object.keys(env)
          .filter((name) => RELEVANT.test(name))
          .toSorted()
      ).toEqual([
        "TERRARIUM_JETSTREAM_URL",
        "TERRARIUM_PLC_URL",
        "TERRARIUM_PROXY_URL",
        "TERRARIUM_URL"
      ]);
    });

    // In CI a sandbox is on free ports, so a suite nothing preloads can't have them written in.
    it("says where the PLC directory, Jetstream and the proxy are, in a sandbox it uses and in one it starts", async () => {
      const there = { plc: 200, jetstream: true };

      await expect(running(script("ask.mjs"), { url: open.url })).resolves.toBe(
        0
      );
      expect(JSON.parse(await readFile(out, "utf8"))).toEqual({
        ...there,
        proxy: open.proxy.ca
      });

      await rm(out);
      vi.stubEnv("CI", "true");
      await expect(running(script("ask.mjs"), {})).resolves.toBe(0);
      expect(JSON.parse(await readFile(out, "utf8"))).toMatchObject({
        ...there,
        proxy: expect.stringContaining("BEGIN CERTIFICATE") as string
      });
    });

    // From the shell, as a CI job has it: a flag that isn't passed on is a promise nobody keeps.
    describe("from the command line", () => {
      it(
        "has the sandbox it starts refuse, and the command use its proxy",
        async () => {
          const asked = join(dir, "refuses.json");

          await writeFile(
            join(dir, "refuses.mjs"),
            `import { writeFileSync } from "node:fs";
const proxy = await (await fetch(process.env.TERRARIUM_URL + "/proxy")).json();
writeFileSync(process.argv[2], JSON.stringify({ unowned: proxy.unowned, used: process.env.HTTPS_PROXY === process.env.TERRARIUM_PROXY_URL }));`
          );

          const child = fork(
            CLI,
            [
              "run",
              `node "${join(dir, "refuses.mjs")}" "${asked}"`,
              "--proxy",
              "--unowned",
              "refuse"
            ],
            {
              cwd: dir,
              env: { ...process.env, CI: "true" },
              execArgv: [],
              timeout: PROCESS_HOOK_MS
            }
          );

          await expect(once(child, "close")).resolves.toEqual([0, null]);
          expect(JSON.parse(await readFile(asked, "utf8"))).toEqual({
            unowned: "refuse",
            used: true
          });
        },
        2 * PROCESS_HOOK_MS
      );

      // What the error above says to do.
      it(
        "starts a sandbox that refuses, for runs to use",
        async () => {
          const child = fork(
            CLI,
            ["start", "--port", "0", "--unowned", "refuse"],
            {
              cwd: dir,
              execArgv: [],
              stdio: ["ignore", "pipe", "inherit", "ipc"],
              timeout: PROCESS_HOOK_MS
            }
          );

          try {
            const [line]: unknown[] = await once(
              createInterface({ input: child.stdout ?? process.stdin }),
              "line"
            );
            const { control } = JSON.parse(String(line)) as { control: string };

            await expect(proxyOf(control)).resolves.toMatchObject({
              unowned: "refuse"
            });
          } finally {
            child.kill();
            await once(child, "close");
          }
        },
        2 * PROCESS_HOOK_MS
      );
    });
  }
);
