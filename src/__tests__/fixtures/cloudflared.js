// A process that stands where `cloudflared tunnel --url <target>` would, for tests on a machine with no cloudflared: it says on stderr what a quick tunnel says, the address it was given boxed among the rest, and stays until it's stopped. The address is a name of its own under trycloudflare.com, which the tests' browser takes to their stand-in for tunnels, which carries what reaches it to the dev server, as Cloudflare's edge and the tunnel would. It writes a line to `FAKE_CLOUDFLARED_LOG`, if that's set, with what it was asked, which process it is, the name it was given, and which of cloudflared's settings its environment has. `FAKE_CLOUDFLARED=silent` never gives an address, `FAKE_CLOUDFLARED=unconnected` gives one that never connects, `FAKE_CLOUDFLARED=fail` stops first, as cloudflared does when Cloudflare's API can't be reached, and `FAKE_CLOUDFLARED=first` does so for every one but the first in the log, as when Cloudflare refuses several tunnels asked for at once.
import { randomBytes } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import process from "node:process";
import { setInterval } from "node:timers";

const log = process.env.FAKE_CLOUDFLARED_LOG;
const mode = process.env.FAKE_CLOUDFLARED;

const words = ["quiet", "river", "amber", "falcon", "maple", "orbit"];
const name = `${[...randomBytes(4)].map((byte) => words[byte % words.length]).join("-")}-${randomBytes(2).toString("hex")}`;

if (log !== undefined) {
  appendFileSync(
    log,
    `${JSON.stringify({
      args: process.argv.slice(2),
      pid: process.pid,
      host: `${name}.trycloudflare.com`,
      settings: Object.keys(process.env).filter((each) =>
        each.toUpperCase().startsWith("TUNNEL_")
      )
    })}\n`
  );
}

const say = (level, line) => {
  process.stderr.write(
    `${new Date().toISOString().replace(/\.\d+Z$/u, "Z")} ${level} ${line}\n`
  );
};

say(
  "INF",
  "Thank you for trying Cloudflare Tunnel. Doing so, without a Cloudflare account, is a quick way to experiment and try it out. However, be aware that these account-less Tunnels have no uptime guarantee."
);
say("INF", "Requesting new quick Tunnel on trycloudflare.com...");

if (mode === "fail") {
  say(
    "ERR",
    'failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel": dial tcp: lookup api.trycloudflare.com: no such host'
  );
  process.exit(1);
}

if (
  mode === "first" &&
  JSON.parse(readFileSync(log, "utf8").split("\n")[0]).pid !== process.pid
) {
  say("ERR", 'Error unmarshaling QuickTunnel response: status_code="429"');
  process.exit(1);
}

if (mode !== "silent") {
  const lines = [
    "Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):",
    `https://${name}.trycloudflare.com`
  ];
  const width = Math.max(...lines.map((line) => line.length));
  const border = `+${"-".repeat(width + 4)}+`;

  for (const line of [
    border,
    ...lines.map((each) => `|  ${each.padEnd(width)}  |`),
    border
  ]) {
    say("INF", line);
  }

  if (mode !== "unconnected") {
    say("INF", "Registered tunnel connection connIndex=0 protocol=quic");
  }
}

// Until it's stopped.
setInterval(() => undefined, 60_000);
