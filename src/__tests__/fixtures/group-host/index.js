/* oxlint-disable eslint/no-undef, import/no-default-export, import/no-anonymous-default-export -- a Worker's globals (fetch, URL, Response, WebSocketPair), which this linter's environment doesn't declare, and its handler, which is its module's default export */
// A Worker that stands where a group host would and says what it was given: the address it was asked at, its settings, variables and secret, a count its Durable Object keeps, a DID document from its PLC directory, and what the network answered it. And as much of a host's joining and admitting as `admit` needs, for groups it makes up from their DIDs. Given the `Firehose` Durable Object, as much of a group moving between hosts as the sandbox sees: groups a test hands it to hold, their handles, their blobs, and the frames a test has it send on its firehose.

/** Each group's members' roles and its waiting requests, by `<group> <member>`. */
const memberships = new Map();
const waiting = new Set();

/** The DID a service auth token names as its issuer. */
const caller = (request) => {
  const [, claims = ""] = (request.headers.get("authorization") ?? "").split(
    "."
  );

  return JSON.parse(atob(claims.replaceAll("-", "+").replaceAll("_", "/"))).iss;
};

const refuse = (error, message) =>
  Response.json({ error, message }, { status: 400 });

/**
 * A membership write, as a host answers it. A group whose DID has `open` in it lets anyone in at once. One whose DID ends in `-reference` refuses as Bluesky's reference host does: a membership made for someone who isn't waiting, as a member isn't, is its own `JoinRequestNotFound`. Any other refuses one made over a member's as any repo refuses a record that's there.
 */
const writeMembership = (group, { $type, rkey, value }) => {
  const key = `${group} ${rkey}`;

  if ($type.endsWith("#update")) {
    if (!memberships.has(key)) {
      return refuse(
        "InvalidRequest",
        `no record at org.atgrp.membership/${rkey}`
      );
    }
  } else if (group.endsWith("-reference") && !waiting.has(key)) {
    return refuse("JoinRequestNotFound", "No join request is waiting.");
  } else if (memberships.has(key)) {
    return refuse(
      "InvalidRequest",
      `there is a record already at org.atgrp.membership/${rkey}`
    );
  }

  waiting.delete(key);
  memberships.set(key, value.roles);

  return undefined;
};

/** The groups it holds, by handle, as a test hands them to it: the DIDs are made, and moved, by the test, with operations it signs. */
const held = new Map();

/** Its firehose, given this Durable Object: every socket open on it, sent whatever frame a test asks it to send, as the host would send it. */
export class Firehose {
  sockets = new Set();

  async fetch(request) {
    if (request.headers.get("upgrade") === "websocket") {
      const { 0: client, 1: server } = new WebSocketPair();

      server.accept();
      this.sockets.add(server);
      server.addEventListener("close", () => this.sockets.delete(server));

      return new Response(null, { status: 101, webSocket: client });
    }

    const frame = await request.arrayBuffer();

    for (const socket of this.sockets) {
      socket.send(frame);
    }

    return new Response(String(this.sockets.size));
  }
}

export class Count {
  constructor(ctx) {
    this.ctx = ctx;
  }

  async fetch() {
    const count = ((await this.ctx.storage.get("count")) ?? 0) + 1;

    await this.ctx.storage.put("count", count);

    return new Response(String(count));
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // Each of its paths under `/xrpc/` too, which are the host's own even where the sandbox sends the rest at its address to a console.
    const path = url.pathname.replace(/^\/xrpc(?=\/)/u, "");

    const firehose = env.FIREHOSE?.get(env.FIREHOSE.idFromName("one"));

    // Its firehose, which the sandbox follows, and a frame a test has it send there. Open and quiet without the Durable Object.
    if (
      firehose &&
      (request.headers.get("upgrade") === "websocket" || path === "/emit")
    ) {
      return firehose.fetch(request);
    }

    if (request.headers.get("upgrade") === "websocket") {
      const { 0: client, 1: server } = new WebSocketPair();

      server.accept();

      return new Response(null, { status: 101, webSocket: client });
    }

    if (path === "/count") {
      return env.COUNT.get(env.COUNT.idFromName("one")).fetch(request);
    }

    if (path === "/blob") {
      await env.FILES.put("kept", "a file");

      return new Response(await (await env.FILES.get("kept")).text());
    }

    // Any one of its variables, by name.
    if (path === "/var") {
      return Response.json(env[url.searchParams.get("name")] ?? null);
    }

    // A DID document, from the PLC directory it was told of.
    if (path.startsWith("/plc/")) {
      return fetch(`${env.PLC_URL}/${path.slice("/plc/".length)}`);
    }

    // A route of its own beyond the reference host's paths, and the host's own 404 for any other under it.
    if (path.startsWith("/experimental/")) {
      return path === "/experimental/inboxes"
        ? Response.json({ inboxes: url.searchParams.get("group") })
        : new Response("Not found", { status: 404 });
    }

    if (path === "/outside") {
      return new Response(String((await fetch("https://example.com/")).status));
    }

    if (path === "/.well-known/oauth-protected-resource") {
      return Response.json({ resource: env.PUBLIC_URL });
    }

    // A group to hold under a handle, or with no DID, to let go of.
    if (path === "/hold") {
      const { handle, did } = await request.json();

      if (did) {
        held.set(handle, did);
      } else {
        held.delete(handle);
      }

      return new Response(null, { status: 204 });
    }

    if (path === "/org.atgrp.internal.createGroup") {
      const { handle } = await request.json();
      const did = held.get(handle);

      return did
        ? Response.json({
            did,
            members: `at:space/${did}/org.atgrp.members/self`
          })
        : refuse("InvalidRequest", `no group is held at ${handle}`);
    }

    // A handle it holds, asked at the handle's own address.
    if (path === "/.well-known/atproto-did") {
      const did = held.get(url.hostname);

      return did
        ? new Response(did, { headers: { "content-type": "text/plain" } })
        : new Response("Not found", { status: 404 });
    }

    // A blob, which says which host it came from.
    if (path === "/com.atproto.sync.getBlob") {
      return new Response(`${env.PUBLIC_URL} ${url.searchParams.get("cid")}`);
    }

    if (path === "/org.atgrp.requestJoin") {
      const { group } = await request.json();
      const key = `${group} ${caller(request)}`;

      if (group.includes("open")) {
        memberships.set(key, ["member"]);

        return Response.json({ status: "admitted" });
      }

      waiting.add(key);

      return Response.json({ status: "pending" });
    }

    if (path === "/org.atgrp.listJoinRequests") {
      const group = url.searchParams.get("group");

      return Response.json({
        requests: [...waiting]
          .filter((key) => key.startsWith(`${group} `))
          .map((key) => ({
            member: key.slice(group.length + 1),
            createdAt: new Date().toISOString()
          }))
      });
    }

    if (path === "/org.atgrp.internal.getGroupAuth") {
      return Response.json({ accessJwt: "a group token" });
    }

    if (path === "/com.atproto.space.applyWrites") {
      const { repo, writes } = await request.json();

      return (
        writes.map((write) => writeMembership(repo, write)).find(Boolean) ??
        Response.json({})
      );
    }

    if (path === "/oauth/revoke") {
      return new Response(null);
    }

    // A member's roles, as the group's writes left them.
    if (path === "/roles") {
      return Response.json(
        memberships.get(
          `${url.searchParams.get("group")} ${url.searchParams.get("member")}`
        ) ?? null
      );
    }

    return Response.json({
      host: url.host,
      publicUrl: env.PUBLIC_URL,
      handleDomain: env.HANDLE_DOMAIN,
      consoleUrl: env.CONSOLE_URL,
      key: env.KEY
    });
  }
};
