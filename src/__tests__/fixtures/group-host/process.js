// A process that stands where a group host that's a command would, or its console, and says what it was given: the address it was asked at, and its settings, and which process it is; or at `/environment`, everything in its environment. Its firehose opens, and is quiet. It stops when its input closes, as `terrarium-group-host` stops the reference host; with `--ignore-input` it doesn't, as the reference console, a SvelteKit Node server, never reads its input; and with `--ignore-signals` it won't stop when signalled either, where a signal can be ignored. With `--late` it takes a second to get as far as listening, as a program with more to load does.
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import process from "node:process";
import { setTimeout } from "node:timers";
import { WebSocketServer } from "ws";

const flags = new Set(process.argv.slice(2));
const server = createServer((request, response) => {
  response.setHeader("content-type", "application/json");

  if (request.url.endsWith("/environment")) {
    response.end(JSON.stringify(process.env));

    return;
  }

  response.end(
    JSON.stringify({
      host: request.headers["x-forwarded-host"] ?? request.headers.host,
      publicUrl: process.env.PUBLIC_URL,
      handleDomain: process.env.HANDLE_DOMAIN,
      consoleUrl: process.env.CONSOLE_URL,
      groupHost: process.env.GROUP_HOST,
      dnsServers: process.env.DNS_SERVERS,
      pid: process.pid
    })
  );
});

// oxlint-disable-next-line eslint/no-new -- it answers the server's upgrades, and nothing else needs it.
new WebSocketServer({ server });

setTimeout(
  () => {
    server.listen(Number(process.env.PORT), "127.0.0.1", () => {
      process.stdout.write(`listening on ${process.env.PORT}\n`);
    });
  },
  flags.has("--late") ? 1000 : 0
);

if (flags.has("--ignore-signals")) {
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, () => {
      process.stdout.write(`ignored ${signal}\n`);
    });
  }
}

if (!flags.has("--ignore-input")) {
  process.stdin.on("end", () => {
    // What a host writes as it stops, a moment after it's asked, as the reference host's database is: there afterwards only if it was let stop on its own.
    setTimeout(() => {
      if (process.env.DATA_DIR !== undefined) {
        writeFileSync(join(process.env.DATA_DIR, "stopped"), "");
      }

      process.exit(0);
    }, 100);
  });
  process.stdin.resume();
}
