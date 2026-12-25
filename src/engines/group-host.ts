import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
// Not the globals, which a test's fake timers take the place of in this process.
import { clearTimeout, setTimeout } from "node:timers";
import { setTimeout as sleep } from "node:timers/promises";
import type { WebSocket as WorkerWebSocket } from "miniflare";
import { WebSocket } from "ws";
import { forwardTo } from "../apps";
import { startDnsServer } from "../dns";
import { echo, outputLines, reporter, type Reporter } from "../events";
import { freePort, onNamedPort, onOwnPort, PortInUseError } from "../free-port";
import { inert } from "../inert";
import { once } from "../lifetime";
import type { Proxy } from "../proxy";
import type { Terrarium } from "../terrarium";
import {
  startWorkerHost,
  type GroupHostWorker,
  type StartedHost
} from "./group-host-worker";
import {
  DEFAULT_GROUP_HOST,
  groupHostNames,
  type GroupHostNames
} from "./group-host-names";
import { temporaryDirectory } from "../temporary";
import { helperEnv } from "./helper-env";
import { lastPrinted, seconds, START_MS, within } from "./ready";
import { forward } from "./reference";

/**
 * The sandbox's group host: a PDS for group accounts, the authority for each group's spaces, and each group's OAuth server. Either a process, such as Bluesky's reference host, `bluesky-social/group-host`: a Rust server Terrarium can't ship, so the command that starts it is the caller's, built with the patch in `engines/group-host` so that its requests to others' servers go through a proxy and trust the proxy's certificate authority. Or a Worker, from its bundle, run under Miniflare (`./group-host-worker`). Everything else is Terrarium's: its configuration, named as the reference host names it, its way into the sandbox and no further, and its console, the SvelteKit app where a member approves an app's request to act as a group.
 */

/** The paths a deployment's proxy sends to the host itself, as the host's `docs/deploying.md` has it. It sends everything else at the host's address to the console, which apps link to there (`/new`, `/g/<handle>`). */
const HOST_PATHS = /^\/(?:xrpc|oauth|\.well-known|img)\//u;

export interface GroupHostOptions {
  /** Its name, which its addresses are made from (`groupHostNames`). `groups` when left out. */
  readonly name?: string | undefined;
  /** The command that starts the host, and its arguments. Run as it is, with Terrarium's settings in its environment, and `env`. */
  readonly command?: readonly string[] | undefined;
  /** Or the host as a Worker: its bundle and bindings, run under Miniflare with Terrarium's settings as its variables. */
  readonly worker?: GroupHostWorker | undefined;
  /** The command that starts its console (`node build` in the host's `web` directory, once built), which an app's sign-in as a group needs. Without it, groups work but apps can't sign in as one. */
  readonly console?: readonly string[] | undefined;
  /** Variables of its own for the command and the console, which are handed little else of this process's environment (`helperEnv`). Over Terrarium's settings, but for those in `FIXED`. */
  readonly env?: Readonly<Record<string, string>> | undefined;
  /** Path prefixes its deployment's proxy sends to the host, beside `HOST_PATHS`, rather than to its console: routes of its own, such as `/experimental/`. Each is whole path segments, with or without its last slash: `/experimental` takes `/experimental/inboxes`, and not `/experimentally`. */
  readonly paths?: readonly string[] | undefined;
  /** The port the host listens on, where Terrarium reaches it at `127.0.0.1`. A free one when left out. */
  readonly port?: number | undefined;
  /** The port its console listens on, at `127.0.0.1`. A free one when left out. */
  readonly consolePort?: number | undefined;
  /** The port of the proxy a command's host sends its requests through, on this machine: at `127.0.0.1`, or at Windows' address on the WSL network when the host runs in WSL. A free one when left out. A Worker's requests reach the sandbox through Miniflare instead. */
  readonly proxyPort?: number | undefined;
  /** Where the host keeps its database, blobs and keys. For a command, a temporary directory, removed on dispose, when left out; for a Worker, memory. */
  readonly dir?: string | undefined;
  /** How long the host, and then its console, each has to answer before the start is given up on. `START_MS` when left out. */
  readonly readyMs?: number | undefined;
}

export interface GroupHostEngine {
  /** Send a request to the host, as if it arrived at the host it names. */
  fetch(request: Request): Promise<Response>;
  /** Open its firehose, which `hear` listens to from before it opens, so nothing it says first is missed. */
  upgrade(
    url: string,
    hear?: (socket: WebSocket | WorkerWebSocket) => void
  ): Promise<WebSocket | WorkerWebSocket>;
  /** Settled if its process ends on its own, with how, and the last of what it printed. A Worker's never does: Miniflare starts its `workerd` again. */
  readonly died?: Promise<string> | undefined;
  /** Its console, when it has one: a request to `https://groups.internal`, or wherever its name puts it. */
  readonly console?: (request: Request) => Promise<Response>;
  /** Where the host itself listens, on this machine. */
  readonly origin: string;
  /** Where the host and its console really listen: Terrarium's own traffic, which an interceptor must let through. */
  readonly runtimes: readonly string[];
  /** Stop the host and its console. Disposing again waits on the first. */
  dispose(): Promise<void>;
}

/** Whether a command runs in WSL, from Windows: it's started by `wsl.exe`, which hands a Linux process only the variables `WSLENV` names, and can reach Windows only at the WSL network's own address. */
const inWsl = (command: readonly string[]): boolean =>
  process.platform === "win32" &&
  /^wsl(?:\.exe)?$/iu.test(basename(command[0] ?? ""));

/** Windows' adapter on the WSL network, and the address it has there, which a Linux process in WSL reaches it at, and nothing on the LAN does. */
const wslAdapter = (): { readonly name: string; readonly address: string } => {
  const found = Object.entries(networkInterfaces())
    .filter(([name]) => name.startsWith("vEthernet (WSL"))
    .flatMap(([name, addresses]) =>
      (addresses ?? []).map(({ address, family, internal }) => ({
        name,
        address,
        family,
        internal
      }))
    )
    .find(({ family, internal }) => family === "IPv4" && !internal);

  if (found === undefined) {
    throw new Error(
      "Terrarium found no WSL network adapter (vEthernet (WSL)) to listen for the group host on. Start WSL once, then try again."
    );
  }

  return { name: found.name, address: found.address };
};

/** wsl.exe's options that take a value: which distribution, as whom, and where. */
const WSL_VALUED = new Set(["-d", "--distribution", "-u", "--user", "--cd"]);

/** The part of a command in WSL that picks where it runs, `wsl -d Ubuntu`: wsl.exe and its options, up to what it runs (`-e`, `--exec`, `--`, or the first word that isn't an option), so a probe runs in the same distribution, as the same user, as the host. */
export const wslLauncher = (command: readonly string[]): string[] => {
  const launcher = command.slice(0, 1);

  for (let at = 1; at < command.length; at++) {
    const arg = command[at] ?? "";

    if (
      arg === "-e" ||
      arg === "--exec" ||
      arg === "--" ||
      !arg.startsWith("-")
    ) {
      break;
    }

    launcher.push(arg);

    if (WSL_VALUED.has(arg)) {
      at += 1;
      launcher.push(command[at] ?? "");
    }
  }

  return launcher;
};

/** How long the probe from WSL waits for Windows to answer, in seconds. A firewall drops the connection rather than refusing it, so silence is the sign. */
const PROBE_SECONDS = 3;

/**
 * Whether a process in WSL reaches Windows at `address`:`port`, where the host's proxy listens, asked from the distribution `command` runs in. Windows' firewall drops what WSL sends it unless a rule lets it in, and a host that can't reach its proxy fails later and far from the cause: every lookup it makes falls through to the network, which the sandbox refuses, after a timeout each. So it's asked first, with bash's `/dev/tcp`; a distribution with no bash or no `timeout` isn't asked, and the host starts as it would have.
 */
const reachesWindows = async (
  command: readonly string[],
  { name, address }: { readonly name: string; readonly address: string },
  port: string
): Promise<void> => {
  const [file = "", ...args] = wslLauncher(command);
  const probe = spawn(
    file,
    [
      ...args,
      "-e",
      "bash",
      "-c",
      `timeout ${String(PROBE_SECONDS)} bash -c '</dev/tcp/${address}/${port}'`
    ],
    { stdio: "ignore", windowsHide: true, env: helperEnv() }
  );
  const exited = new Promise<number | null>((resolve) => {
    probe.once("exit", resolve);
    probe.once("error", () => {
      resolve(null);
    });
  });
  // The probe has a limit of its own, but WSL, which may have to start first, doesn't.
  const code = await within(
    START_MS,
    exited,
    () =>
      `WSL didn't answer in ${seconds(START_MS)}, when Terrarium asked it (\`${[file, ...args].join(" ")}\`) whether it reaches Windows at ${address}:${port}, which the group host has to.`
  ).finally(() => probe.kill());

  // 124 is `timeout`'s own: nothing answered.
  if (code === 124) {
    throw new Error(
      `The group host, in WSL, can't reach Terrarium at ${address}:${port}, on Windows' WSL network adapter (${name}): nothing answered from WSL in ${String(PROBE_SECONDS)} seconds, which is Windows' firewall dropping what WSL sends it. Allow inbound connections on that adapter, then try again; from an elevated PowerShell, for example:\n\n    New-NetFirewallRule -DisplayName "WSL" -Direction Inbound -InterfaceAlias "${name}" -Action Allow`
    );
  }
};

/** A process Terrarium starts and stops. It's asked to stop by closing its input, which a wrapper in WSL can hear where a signal to `wsl.exe` never reaches the Linux process, then by a signal once `grace` milliseconds have passed, then killed. */
interface Started {
  readonly child: ChildProcess;
  /** The last of what it has printed, on stdout and stderr, as an error says it. */
  said(): string;
  /** Once it has ended, how: `exit 3`, or the signal that did it. Or why it couldn't be started at all, which is all Node says of one that couldn't. */
  ended(): Promise<{ readonly started: boolean; readonly how: string }>;
  stop(grace: number): Promise<void>;
}

/** How long a host that's a command has to stop on its own once its input closes, before it's signalled: the reference host, through `terrarium-group-host` in WSL, takes 0.1 to 0.3 seconds. Past it, the wrapper has heard its input close all the same, and stops the host itself; only waiting for it is given up. */
const HOST_GRACE = 1000;

/** How long a process has, once signalled, before it's killed: a signal can be caught and ignored, except on Windows, where it's the kill. A second is plenty for a server that answers one by closing its connections, as SvelteKit's Node server does. */
const KILL_AFTER = 1000;

/** How long after a process has ended the last of what it printed may take to arrive, which its end can overtake. */
const DRAIN_MS = 500;

/** How much of the group host's own logging to show: `TERRARIUM_GROUP_HOST_LOG=info`, as `RUST_LOG` takes it. */
const LOG_LEVEL = process.env["TERRARIUM_GROUP_HOST_LOG"];

const start = (
  command: readonly string[],
  env: Readonly<Record<string, string>>,
  paths: readonly string[],
  report: Reporter
): Started => {
  const [file = "", ...args] = command;
  const names = [
    ...Object.keys(env).filter((name) => !paths.includes(name)),
    ...paths.map((name) => `${name}/p`)
  ];
  const child = spawn(file, args, {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    env: helperEnv({
      ...env,
      // What wsl.exe hands the Linux process, with paths made Linux paths. Nothing reads it anywhere else.
      ...(process.platform === "win32" && { WSLENV: names.join(":") })
    })
  });
  const printed = lastPrinted();
  const keep = (chunk: Buffer): void => {
    printed.add(chunk.toString("utf8"));
  };
  const errors = outputLines(report, "stderr");
  let stopping = false;
  const exited = new Promise<{ started: boolean; how: string }>((resolve) => {
    child.once("exit", (code, signal) => {
      resolve({ started: true, how: signal ?? `exit ${String(code)}` });
    });
    child.once("error", (error) => {
      resolve({ started: false, how: error.message });
    });
  });
  const drained = new Promise<void>((resolve) => {
    child.once("close", () => {
      resolve();
    });
  });

  child.once("exit", (code) => {
    if (!stopping) {
      report({
        kind: "lifecycle",
        failed: true,
        data: { state: "exited", code }
      });
    }
  });
  child.stdout.on("data", keep);
  child.stderr.on("data", (chunk: Buffer) => {
    keep(chunk);
    errors(chunk);
  });

  if (LOG_LEVEL !== undefined) {
    echo(child.stderr);
  }

  return {
    child,
    said: () => printed.said(),
    async ended() {
      const how = await exited;

      await Promise.race([drained, sleep(DRAIN_MS, undefined, { ref: false })]);

      return how;
    },
    async stop(grace) {
      stopping = true;

      if (child.exitCode !== null || child.signalCode !== null) {
        return;
      }

      child.stdin.end();

      const signal = setTimeout(() => {
        child.kill();
      }, grace);
      const kill = setTimeout(() => {
        child.kill("SIGKILL");
      }, grace + KILL_AFTER);

      await exited;
      clearTimeout(signal);
      clearTimeout(kill);
    }
  };
};

/** Until `url` answers at all: for a server that says nothing when it's ready, and for one in WSL, whose port reaches Windows a moment after it's listening. */
const answers = async (url: string, signal: AbortSignal): Promise<void> => {
  while (!signal.aborted) {
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each try waits on the one before.
      await fetch(url, { signal });

      return;
    } catch {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each try waits on the one before.
      await sleep(100, undefined, { signal });
    }
  }
};

/** What a program prints when something else has a port it was told to listen on, which is all that says so of somebody else's program: Node's name for the error, the system's own words for it, as Rust, Go, Python and C repeat them, and its numbers on macOS, Linux and Windows as Rust adds them. */
const SAYS_IN_USE =
  /\bEADDRINUSE\b|address already in use|\(os error (?:48|98|10048)\)/iu;

/** How long a console that answers has to say it's listening, or that it couldn't: twice what Node has taken to start and say something on a busy machine. */
const SETTLE_MS = 5000;

/** Until what answered at a console's port can be taken for the console, rather than another program that took the port first, which answers before the console has got as far as finding out. The reference console says where it listens (`Listening on http://127.0.0.1:<port>`), and one that couldn't says so and ends, which `untilReady` hears. One that says neither is taken at its answer after `SETTLE_MS`. */
const settled = async (
  started: Started,
  port: number,
  signal: AbortSignal
): Promise<void> => {
  const pause = async (until: () => boolean): Promise<void> => {
    for (let waited = 0; waited < SETTLE_MS && !until(); waited += 50) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each look waits on the one before.
      await sleep(50, undefined, { signal });
    }
  };

  await pause(() => started.said().includes(String(port)));

  if (SAYS_IN_USE.test(started.said())) {
    await pause(() => false);
  }
};

/** Until a process is ready, as `waiting` finds it, which it can fail to be in two ways: it ends, or couldn't be started at all, or it takes longer than `ms`. Either says what was run, what came of it, and the last of what it printed. */
const untilReady = async (
  what: string,
  command: readonly string[],
  started: Started,
  ms: number,
  waiting: (signal: AbortSignal) => Promise<void>
): Promise<void> => {
  const over = new AbortController();
  const said = (how: string): string =>
    `${what}, \`${command.join(" ")}\` ${how}.${started.said()}`;
  const ended = async (): Promise<never> => {
    const { started: ran, how } = await started.ended();

    throw new (SAYS_IN_USE.test(started.said()) ? PortInUseError : Error)(
      said(
        ran
          ? `stopped before it was ready (${how})`
          : `couldn't be started: ${how}`
      )
    );
  };

  try {
    await within(ms, Promise.race([waiting(over.signal), ended()]), () =>
      said(`wasn't ready after ${seconds(ms)}, and was stopped`)
    );
  } finally {
    over.abort();
  }
};

/** What Terrarium tells the host, named as the reference host names its settings: in a command's environment, or as a Worker's variables. */
const settings = ({
  host,
  handleDomain,
  console
}: GroupHostNames): Readonly<Record<string, string>> => ({
  PUBLIC_URL: `https://${host}`,
  PLC_URL: "https://plc.directory",
  HANDLE_DOMAIN: `.${handleDomain}`,
  // A handle's own /.well-known/atproto-did, which the sandbox answers for every handle it holds, rather than Bluesky's AppView.
  HANDLE_RESOLVERS: "well-known",
  CONSOLE_URL: `https://${console}`,
  // Every request here comes from one address, the sandbox's.
  RATE_LIMITS: "off",
  // Anyone in the sandbox may start a group, with no invite code from its operator, and no relay is asked to crawl it: Jetstream follows its firehose.
  INVITE_REQUIRED: "false",
  PDS_CRAWLERS: "",
  // Handles found in the PLC directory's export, not a typeahead service outside the sandbox.
  ACTOR_SEARCH: "plc"
});

/** The settings that say where Terrarium puts the host and what it reaches, which a Worker's own `vars` can't change: changed, the host would name itself, its groups' handles or its console where the sandbox doesn't answer, or keep its groups' DIDs in another PLC directory. The others are choices for a sandbox, which they can. */
const ADDRESSES: ReadonlySet<string> = new Set([
  "PUBLIC_URL",
  "PLC_URL",
  "HANDLE_DOMAIN",
  "CONSOLE_URL"
]);

/** What a command's `env` can't change, nor its console's: `ADDRESSES`, and the rest of what says where each is and how it reaches the sandbox, and nothing else. */
const FIXED: ReadonlySet<string> = new Set([
  ...ADDRESSES,
  "PORT",
  "HOST",
  "GROUP_HOST",
  "HOST_HEADER",
  "PROTOCOL_HEADER",
  "DATA_DIR",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "DNS_SERVERS",
  "WSLENV"
]);

/** A host that's a process: started with Terrarium's settings in its environment and a proxy of its own into the sandbox, and stopped by closing its input. */
const startCommandHost = async (
  terrarium: Terrarium,
  command: readonly string[],
  vars: Readonly<Record<string, string>>,
  {
    port: hostPort,
    proxyPort = 0,
    dir,
    what,
    component,
    readyMs
  }: Pick<GroupHostOptions, "proxyPort" | "dir"> & {
    readonly port: number;
    /** What an error calls it. */
    readonly what: string;
    readonly component: string;
    readonly readyMs: number;
  }
): Promise<StartedHost> => {
  // What's started is let go, last first, if the host never gets as far as answering: the host, its proxy, then its temporary directory.
  await using starting = new AsyncDisposableStack();
  const data = dir ?? starting.use(await temporaryDirectory()).path;

  const adapter = inWsl(command) ? wslAdapter() : undefined;
  const report = reporter(terrarium.events, component);
  // Loaded here: a Worker host reaches the sandbox through Miniflare, and never needs the proxy's certificates (node-forge).
  const { startProxy } = await import("../proxy");
  /** The host's own proxy: every request it makes to someone else's server comes here, and only the sandbox answers. An IP address, since the host resolves names to public addresses only, and on the WSL network rather than every address when it's in WSL. */
  const proxy: Proxy = starting.use(
    await onNamedPort(
      proxyPort,
      `\`groupHost.proxyPort\` (${component})`,
      async (at) =>
        startProxy(terrarium, {
          host: adapter?.address ?? "127.0.0.1",
          port: at,
          unowned: "refuse",
          from: component,
          upgrade(_, socket) {
            socket.close(1008, "The group host has no Jetstream to follow.");
          }
        })
    )
  );
  if (adapter !== undefined) {
    await reachesWindows(command, adapter, new URL(proxy.url).port);
  }

  const ca = join(data, "terrarium-ca.pem");

  await mkdir(data, { recursive: true });
  await writeFile(ca, proxy.ca);

  // Where it looks up a lexicon's `_lexicon` record, as on the network: on the proxy's address, at any free port over UDP. Not the proxy's own port number, which Windows may hold back for UDP alone (EACCES) where it lets TCP have it.
  const dns = await startDnsServer(terrarium, {
    host: new URL(proxy.url).hostname,
    port: 0,
    from: component
  });

  starting.defer(async () => dns.close());

  const started = start(
    command,
    {
      ...vars,
      PORT: String(hostPort),
      DATA_DIR: data,
      HTTPS_PROXY: proxy.url,
      HTTP_PROXY: proxy.url,
      NO_PROXY: "localhost,127.0.0.1",
      SSL_CERT_FILE: ca,
      DNS_SERVERS: dns.address,
      ...(LOG_LEVEL !== undefined && { RUST_LOG: LOG_LEVEL })
    },
    ["DATA_DIR", "SSL_CERT_FILE"],
    report
  );

  starting.defer(async () => started.stop(HOST_GRACE));

  const listening = Promise.withResolvers<undefined>();
  let ready = false;
  // Read to the end: a pipe nobody reads fills up and stops the host mid-write.
  const lines = createInterface({
    input: started.child.stdout ?? process.stdin
  });

  lines.on("line", (line) => {
    if (!ready && line.startsWith("listening on")) {
      ready = true;
      listening.resolve(undefined);

      return;
    }

    report({ kind: "output", data: { stream: "stdout", line } });

    if (LOG_LEVEL !== undefined) {
      process.stderr.write(`${inert(line)}\n`);
    }
  });

  await untilReady(what, command, started, readyMs, async (signal) => {
    await listening.promise;
    await answers(`http://127.0.0.1:${String(hostPort)}/xrpc/_health`, signal);
  });

  const at = { host: "127.0.0.1", port: hostPort };
  // Answering: stopping it is the engine's to do now.
  const stop = starting.move();

  const died = async (): Promise<string> => {
    const { how } = await started.ended();

    return `${how}.${started.said()}`;
  };

  return {
    origin: `http://127.0.0.1:${String(hostPort)}`,
    died: died(),
    async fetch(request) {
      return forward(request, at);
    },
    async upgrade(url, hear) {
      const { pathname, search } = new URL(url);
      const socket = new WebSocket(
        `ws://127.0.0.1:${String(hostPort)}${pathname}${search}`
      );

      hear?.(socket);

      await new Promise<void>((resolve, reject) => {
        socket.once("open", () => {
          resolve();
        });
        socket.once("error", reject);
      });

      return socket;
    },
    dispose: once(async () => stop.disposeAsync())
  };
};

/** Start a host and its console, the host on `port`, which only a Worker's can be left without: Miniflare picks it then. */
const startOn = async (
  terrarium: Terrarium,
  {
    name = DEFAULT_GROUP_HOST,
    command,
    worker,
    console: consoleCommand,
    env = {},
    paths = [],
    port,
    consolePort,
    proxyPort,
    dir,
    readyMs = START_MS
  }: GroupHostOptions
): Promise<GroupHostEngine> => {
  if ((command === undefined) === (worker === undefined)) {
    throw new Error(
      "A group host is a command or a Worker: give `groupHost` one of `command` and `worker`."
    );
  }

  /** Its own paths, each ending in one slash, so a prefix is whole segments as `HOST_PATHS` are. */
  const prefixes = paths.map((path) => {
    const prefix = path.replace(/\/*$/u, "/");
    const wrong = /^\/[^?#]*$/u.test(path)
      ? prefix === "/"
        ? "would send the host every page of its console"
        : undefined
      : "isn't an absolute path, such as /experimental/";

    if (wrong !== undefined) {
      throw new Error(
        `A group host's \`paths\` can't include ${path}: it ${wrong}.`
      );
    }

    return prefix;
  });

  const names = groupHostNames(name);
  const vars = settings(names);
  const taken = Object.keys(worker?.vars ?? {}).filter(
    (key) => ADDRESSES.has(key) || (worker?.secrets ?? []).includes(key)
  );

  if (taken.length > 0) {
    throw new Error(
      `A Worker group host's \`vars\` can't set ${taken.join(", ")}: Terrarium sets where the host is and what it reaches, and makes its secrets.`
    );
  }

  const fixed = Object.keys(env).filter((key) => FIXED.has(key.toUpperCase()));

  if (fixed.length > 0) {
    throw new Error(
      `A group host's \`env\` can't set ${fixed.join(", ")}: Terrarium sets where the host and its console are and what they reach.`
    );
  }

  const component = `host:${name}`;
  const what = `The group host ${name}`;
  const consoleReport = reporter(terrarium.events, `console:${name}`);
  let web: Started | undefined;
  let console: ((request: Request) => Promise<Response>) | undefined;
  /** Where its console answers, once it does. */
  let consoleOrigin: string | undefined;
  /** The console, signalled as its input closes: the reference's is SvelteKit's Node server, which stops on a signal and never reads its input, so waiting for it to hear its input close only ever delayed the signal. Not an engine of the sandbox's, so it says when it stops itself. */
  const stopConsole = async (): Promise<void> => {
    if (web === undefined) {
      return;
    }

    consoleReport({ kind: "lifecycle", data: { state: "stopping" } });
    await web.stop(0);
    consoleReport({
      kind: "lifecycle",
      data: { state: "stopped", code: web.child.exitCode }
    });
  };

  /** Its console, told where the host is, or will be: it reaches the host only as each request comes. */
  const startConsoleOn = async (
    program: readonly string[],
    hostOrigin: string,
    webPort: number
  ): Promise<void> => {
    const started = start(
      program,
      {
        PORT: String(webPort),
        HOST: "127.0.0.1",
        GROUP_HOST: hostOrigin,
        // Where it is, as each request Terrarium hands it says: its forms check that a post comes from there. SvelteKit's Node adapter 6 reads no ORIGIN at runtime, only these.
        HOST_HEADER: "x-forwarded-host",
        PROTOCOL_HEADER: "x-forwarded-proto",
        // As much as the host takes in one upload, past the Node adapter's 512K.
        BODY_SIZE_LIMIT: "64M",
        ...env
      },
      [],
      consoleReport
    );

    web = started;
    started.child.stdout?.on("data", outputLines(consoleReport, "stdout"));

    const origin = `http://127.0.0.1:${String(webPort)}`;

    await untilReady(
      `${what}'s console`,
      program,
      started,
      readyMs,
      async (signal) => {
        await answers(`${origin}/_app/version.json`, signal);
        await settled(started, webPort, signal);
      }
    );
    console = forwardTo(origin);
    consoleOrigin = origin;
  };
  const startConsole = async (hostOrigin: string): Promise<void> => {
    if (consoleCommand === undefined) {
      return;
    }

    const startWeb = async (at: number): Promise<void> =>
      startConsoleOn(consoleCommand, hostOrigin, at);

    await (consolePort === undefined
      ? onOwnPort({
          choose: freePort,
          start: startWeb,
          report: consoleReport
        })
      : onNamedPort(
          consolePort,
          `\`groupHost.consolePort\` (${component})`,
          startWeb
        ));
  };
  const startingHost =
    worker === undefined
      ? startCommandHost(
          terrarium,
          command ?? [],
          { ...vars, ...env },
          {
            // A command's is always given (`startGroupHost`).
            port: port ?? 0,
            proxyPort,
            dir,
            what,
            component,
            readyMs
          }
        )
      : startWorkerHost(terrarium, {
          worker,
          vars,
          port,
          dir,
          what,
          component,
          readyMs
        });
  const [hosting, consoling] = await Promise.allSettled([
    startingHost,
    port === undefined
      ? startingHost.then(async ({ origin }) => startConsole(origin))
      : startConsole(`http://127.0.0.1:${String(port)}`)
  ]);

  // Either one not started stops the other, and the host's failure is the one told, as the one the console needs.
  if (hosting.status === "rejected") {
    await stopConsole();
    throw hosting.reason;
  }

  const host = hosting.value;

  if (consoling.status === "rejected") {
    await Promise.all([stopConsole(), host.dispose()]);
    throw consoling.reason;
  }

  const runtimes = [
    host.origin,
    ...(consoleOrigin === undefined ? [] : [consoleOrigin])
  ];

  return {
    origin: host.origin,
    runtimes,
    ...(console && { console }),
    async fetch(request) {
      const { hostname, pathname, search } = new URL(request.url);

      // A console page asked for at the host's address, where a deployment serves it: sent to the console's own, where its sign-in and session cookie are.
      if (
        console &&
        hostname === names.host &&
        !HOST_PATHS.test(pathname) &&
        !prefixes.some((prefix) => pathname.startsWith(prefix))
      ) {
        return new Response(null, {
          status: 307,
          headers: {
            location: `https://${names.console}${pathname}${search}`
          }
        });
      }

      return host.fetch(request);
    },
    upgrade: async (url, hear) => host.upgrade(url, hear),
    died: host.died,
    // Together: a host given time to stop on its own shouldn't hold up the console, nor the console the host.
    dispose: once(async () => {
      await Promise.all([stopConsole(), host.dispose()]);
    })
  };
};

/** Start a group host and its console. A command's host is told its port, so one is chosen before it starts and its console can start beside it, told where it will be: if something else takes that port first, both are started again on another. A Worker's takes its own from Miniflare, which binds the port as it picks it, and its console is told where it is once it's there. */
export const startGroupHost = async (
  terrarium: Terrarium,
  options: GroupHostOptions
): Promise<GroupHostEngine> => {
  const { name = DEFAULT_GROUP_HOST, port, command } = options;
  const startAt = async (at: number): Promise<GroupHostEngine> =>
    startOn(terrarium, { ...options, port: at });

  if (port !== undefined) {
    return onNamedPort(port, `\`groupHost.port\` (host:${name})`, startAt);
  }

  return command === undefined
    ? startOn(terrarium, options)
    : onOwnPort({
        choose: freePort,
        start: startAt,
        report: reporter(terrarium.events, `host:${name}`)
      });
};
