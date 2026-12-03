/* oxlint-disable eslint/no-undef, import/no-default-export, import/no-anonymous-default-export -- a Worker's globals (fetch, URL, Response, WebSocketPair), which this linter's environment doesn't declare, and its handler, which is its module's default export */
// A Worker that stands where a group host would and says what it was given: the address it was asked at, its settings and its secret, a count its Durable Object keeps, a DID document from its PLC directory, and what the network answered it.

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

    // Its firehose, which the sandbox follows: open, and quiet.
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

    // A DID document, from the PLC directory it was told of.
    if (path.startsWith("/plc/")) {
      return fetch(`${env.PLC_URL}/${path.slice("/plc/".length)}`);
    }

    if (path === "/outside") {
      return new Response(String((await fetch("https://example.com/")).status));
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
