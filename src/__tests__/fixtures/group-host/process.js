// A process that stands where a group host that's a command would, or its console, and says what it was given: the address it was asked at, and its settings. Its firehose opens, and is quiet. It stops when its input closes, as `terrarium-group-host` stops the reference host.
import { createServer } from "node:http";
import process from "node:process";
import { WebSocketServer } from "ws";

const server = createServer((request, response) => {
  response.setHeader("content-type", "application/json");
  response.end(
    JSON.stringify({
      host: request.headers["x-forwarded-host"] ?? request.headers.host,
      publicUrl: process.env.PUBLIC_URL,
      handleDomain: process.env.HANDLE_DOMAIN,
      consoleUrl: process.env.CONSOLE_URL,
      groupHost: process.env.GROUP_HOST
    })
  );
});

// oxlint-disable-next-line eslint/no-new -- it answers the server's upgrades, and nothing else needs it.
new WebSocketServer({ server });

server.listen(Number(process.env.PORT), "127.0.0.1", () => {
  process.stdout.write(`listening on ${process.env.PORT}\n`);
});

process.stdin.on("end", () => {
  process.exit(0);
});
process.stdin.resume();
