// A process that stands where a group host that's a command would, and makes groups: only as far as `createGroup` needs, each a DID made up on the spot, with every write taken. What it was asked to make is at `/made`. As a host does, it takes a moment over each, and refuses a handle it has given already.
import { randomInt } from "node:crypto";
import { createServer } from "node:http";
import process from "node:process";
import { text } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocketServer } from "ws";

const made = [];

const answer = async (request) => {
  const body = await text(request);
  const [pathname] = request.url.split("?");

  if (pathname === "/made") {
    return made;
  }

  if (pathname.endsWith("org.atgrp.internal.createGroup")) {
    const { handle } = JSON.parse(body);

    if (made.includes(handle)) {
      return { error: "HandleNotAvailable", message: `${handle} is taken` };
    }

    made.push(handle);
    await sleep(100);

    return {
      did: `did:plc:${Array.from({ length: 24 }, () => "abcdefghijklmnopqrstuvwxyz234567"[randomInt(32)]).join("")}`,
      members: "at:space/members"
    };
  }

  if (pathname.endsWith("requestJoin")) {
    return { status: "pending" };
  }

  if (pathname.endsWith("listJoinRequests")) {
    return { requests: [] };
  }

  if (pathname.endsWith("oauth-protected-resource")) {
    return { resource: process.env.PUBLIC_URL };
  }

  return pathname.endsWith("getGroupAuth") ? { accessJwt: "a.b.c" } : {};
};

const server = createServer(async (request, response) => {
  const said = await answer(request);

  response.writeHead("error" in said ? 400 : 200, {
    "content-type": "application/json"
  });
  response.end(JSON.stringify(said));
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
