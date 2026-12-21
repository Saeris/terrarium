import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import type { Opened, Transport } from "./transport";

/**
 * Addresses from Cloudflare's quick tunnels: `cloudflared tunnel --url <target>`, which needs no Cloudflare account and gives each tunnel a random name under `trycloudflare.com`. Cloudflare's edge ends TLS for every tunnel, so Cloudflare can read all that passes through it. A quick tunnel takes up to 200 requests in flight, carries no Server-Sent Events, and is meant for trying things out, with no uptime promised. Terrarium runs the `cloudflared` it's given or finds on `PATH`, and never downloads one, and what it runs is trusted with every request.
 *
 * It's run on its own terms, not the developer's: a config file of theirs may say where tunnels lead, over whatever `--url` says, and a `TUNNEL_` variable of theirs may rewrite each request's `Host`, both meant for tunnels of their own.
 */

const DOWNLOADS =
  "https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/";

/** The line a quick tunnel says where it is on, inside the box it draws: not Cloudflare's API's address, which it names when something goes wrong. */
const ADDRESS =
  /\|\s+(?<origin>https:\/\/[a-z0-9-]+\.trycloudflare\.com)\s+\|/u;

/** What cloudflared says once its tunnel is connected: before that, Cloudflare answers at the address with an error of its own. */
const CONNECTED = /Registered tunnel connection/u;

export interface CloudflaredOptions {
  /** The cloudflared to run: its path, or a command that runs it, as `[file, ...arguments]`. Found on `PATH` unless given. */
  readonly command?: string | readonly [string, ...string[]] | undefined;
  /** Whether a tunnel's name can be looked up yet, waiting for it as long as is worth waiting (`./resolving`). */
  readonly resolves: (
    hostname: string,
    signal: AbortSignal
  ) => Promise<boolean>;
  /** How long a tunnel may take to say where it is, and as long again to be connected, in milliseconds: 30 seconds unless said. */
  readonly timeout?: number;
}

/** Every cloudflared started and not yet stopped. */
const running = new Set<ChildProcess>();

/** This process's environment without cloudflared's own settings, each of which it takes from a variable that starts with `TUNNEL_`. */
const plain = (): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^TUNNEL_/iu.test(name))
  );

/** Stop every cloudflared still running, as the process ends: however it ends, but for a signal or a kill, which reach cloudflared too from a terminal, or nothing can answer. */
const stopAll = (): void => {
  for (const child of running) {
    child.kill();
  }
};

let stopping = false;

/** Where cloudflared is on `PATH`. */
const find = (): string => {
  const name = process.platform === "win32" ? "cloudflared.exe" : "cloudflared";

  for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
    if (dir !== "") {
      const candidate = join(dir, name);

      try {
        accessSync(candidate, constants.X_OK);

        return candidate;
      } catch {
        // Not here.
      }
    }
  }

  throw new Error(
    `terrarium: sharing the dev server needs cloudflared, which isn't on your PATH. Install it (on macOS, \`brew install cloudflared\`; otherwise from ${DOWNLOADS}), or give its path as the plugin's \`share: { cloudflared: "…" }\`. Terrarium doesn't download it for you.`
  );
};

/** The end of what a process said, to show with what went wrong. */
const tail = (said: string): string => {
  const lines = said.trim().split(/\r?\n/u).slice(-8);

  return lines.length === 0 || lines[0] === "" ? "" : `\n${lines.join("\n")}`;
};

/** Quick tunnels from cloudflared, one for each address asked for. */
export const cloudflared = ({
  command,
  resolves,
  timeout = 30_000
}: CloudflaredOptions): Transport => ({
  async open(target, abandoned) {
    const [file, ...leading] =
      typeof command === "string" ? [command] : (command ?? [find()]);
    const child = spawn(
      file,
      // No config file: an empty name is how cloudflared is told not to look for the developer's.
      [
        ...leading,
        "tunnel",
        "--config",
        "",
        "--no-autoupdate",
        "--url",
        target
      ],
      { env: plain(), stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
    );

    running.add(child);

    // Asked for by a share that was closed since.
    if (abandoned.aborted) {
      child.kill();
    }

    if (!stopping) {
      stopping = true;
      process.on("exit", stopAll);
    }

    const exited = new Promise<void>((resolve) => {
      const gone = (): void => {
        running.delete(child);
        resolve();
      };

      child.once("exit", gone);
      child.once("error", gone);
    });
    const stop = async (): Promise<void> => {
      child.kill();
      await exited;
    };
    let said = "";
    /** Settled once the tunnel is connected, or it's no use waiting any longer. */
    const connected = Promise.withResolvers<boolean>();

    try {
      const origin = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(
            new Error(
              `terrarium: cloudflared gave no address for ${target} within ${String(timeout / 1000)} seconds.${tail(said)}`
            )
          );
        }, timeout);
        const read = (chunk: Buffer): void => {
          // Kept only until it's connected: after that, what it says is let go.
          said += String(chunk);

          const found = ADDRESS.exec(said)?.groups?.["origin"];

          if (found !== undefined) {
            clearTimeout(timer);
            resolve(found);

            if (CONNECTED.test(said)) {
              child.stdout.off("data", read).resume();
              child.stderr.off("data", read).resume();
              connected.resolve(true);
            }
          }
        };

        abandoned.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new Error("terrarium: no longer opening a tunnel."));
        });
        child.stdout.on("data", read);
        child.stderr.on("data", read);
        child.once("error", (error) => {
          clearTimeout(timer);
          reject(
            new Error(
              `terrarium: ${file} couldn't be started: ${error.message}`
            )
          );
        });
        child.once("exit", (code, signal) => {
          clearTimeout(timer);
          reject(
            new Error(
              `terrarium: ${file} stopped (${signal ?? `exit code ${String(code)}`}) before giving an address for ${target}.${tail(said)}`
            )
          );
        });
      });

      const late = setTimeout(() => {
        connected.resolve(false);
      }, timeout);

      child.once("exit", () => {
        connected.resolve(false);
      });
      abandoned.addEventListener("abort", () => {
        connected.resolve(false);
      });

      const isConnected = await connected.promise;

      clearTimeout(late);

      if (abandoned.aborted) {
        throw new Error("terrarium: no longer opening a tunnel.");
      }

      return {
        origin,
        // cloudflared has the name before anyone can look it up, and a browser sent there too soon says there's no such place.
        ready:
          isConnected && (await resolves(new URL(origin).hostname, abandoned)),
        [Symbol.asyncDispose]: stop
      } satisfies Opened;
    } catch (error) {
      await stop();
      throw error;
    }
  }
});
