import { mkdir, readFile, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Request as WorkerRequest } from "miniflare";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { control } from "../control";
import {
  createEventLog,
  formatEvent,
  formatSummary,
  workerdLogs,
  type TerrariumEvent
} from "../events";
import { outbound } from "../miniflare";
import { createTerrarium, type Terrarium } from "../terrarium";
import { PROCESS_HOOK_MS } from "./hooks";

/**
 * The event log is how a person or an agent finds out why something in the sandbox went wrong, from one place, in few lines. A refusal between two services that the service in the middle swallowed has to be findable with one query and show its cause; nothing secret may ever land in it, since it's read by agents and pasted into issues; and reading it must never change what the services see, or it hides the very thing it's for.
 */

/** A JWT with these claims, signed with something recognisable, so a test can tell whether the token itself was kept. */
const SIGNATURE = "c2lnbmF0dXJlLXRoYXQtbXVzdC1uZXZlci1iZS1rZXB0";
const jwt = (claims: Readonly<Record<string, unknown>>): string =>
  [{ alg: "ES256", typ: "JWT" }, claims]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
    .concat(SIGNATURE)
    .join(".");

const claimsOf = (token: string | null): { iat?: number } =>
  JSON.parse(
    Buffer.from(token?.split(".")[1] ?? "", "base64url").toString("utf8")
  ) as { iat?: number };

const form = (fields: Readonly<Record<string, string>>): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(fields).toString()
});

describe("the event log", () => {
  let dir: string;
  let terrarium: Terrarium;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "terrarium-events-"));
    terrarium = await createTerrarium({ dir });
    // A PDS's token endpoint, as far as this needs one: it refuses a client assertion stamped later than its clock, in jose's words, as the reference PDS's does.
    terrarium.mount("pds.example.test", async (request) => {
      const assertion = new URLSearchParams(await request.text()).get(
        "client_assertion"
      );
      const { iat = 0 } = claimsOf(assertion);

      return iat > Math.floor(Date.now() / 1000)
        ? Response.json(
            {
              error: "invalid_client",
              error_description:
                '"iat" claim timestamp check failed (it should be in the past)'
            },
            { status: 400 }
          )
        : Response.json({ token_type: "DPoP" });
    });
  });

  afterAll(async () => {
    await terrarium.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  // The bug this log was made for: a group host's client assertion refused one time in sixty because a Worker's clock ran ahead of Node's. The host swallowed the refusal, so the log has to hold it, and the assertion's `iat` beside the sandbox's clock is what names the cause.
  it("finds a refusal between two services with one query, its reason and the assertion's iat beside the sandbox's clock", async () => {
    // A minute ahead, so it is still ahead when the request arrives however long that takes: a second ahead was behind again whenever the clock ticked over first, and the endpoint then took it.
    const iat = Math.floor(Date.now() / 1000) + 60;
    const response = await terrarium.fetch(
      new Request(
        "https://pds.example.test/oauth/token",
        form({
          grant_type: "authorization_code",
          client_assertion_type:
            "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
          client_assertion: jwt({
            iss: "https://groups.terrarium.test",
            aud: "https://pds.example.test",
            iat,
            exp: iat + 60
          })
        })
      ),
      { from: "host:groups" }
    );

    // Its caller still gets the whole refusal: the log read a copy.
    await expect(response.json()).resolves.toMatchObject({
      error: "invalid_client"
    });

    const refusals = await terrarium.events.list({
      component: "host:groups",
      failed: true
    });
    const [refusal] = refusals;

    expect(refusals).toHaveLength(1);
    expect(refusal).toMatchObject({
      kind: "request",
      from: "host:groups",
      to: "app:pds.example.test",
      failed: true,
      data: {
        method: "POST",
        url: "https://pds.example.test/oauth/token",
        status: 400,
        error: {
          name: "invalid_client",
          message:
            '"iat" claim timestamp check failed (it should be in the past)'
        },
        auth: {
          assertion: {
            iss: "https://groups.terrarium.test",
            aud: "https://pds.example.test",
            iat
          }
        }
      }
    });
    // Stamped after the moment the request reached the sandbox, by the sandbox's own clock: said outright on the event's line.
    expect(iat * 1000).toBeGreaterThan(refusal?.time ?? Infinity);
    expect(refusals.map(formatEvent)).toEqual([
      expect.stringMatching(
        /! request host:groups→app:pds\.example\.test POST pds\.example\.test\/oauth\/token 400 .*invalid_client: "iat" claim timestamp check failed.*assertion iss=https:\/\/groups\.terrarium\.test aud=https:\/\/pds\.example\.test iat=now\+\d+\.\d{3}s/u
      )
    ]);
  });

  // Agents read this log and people paste it into issues: a token, cookie, password or DPoP proof in it would be a leak. That one was sent is what a reader needs.
  it("never keeps a secret, only that one was there", async () => {
    const access = jwt({
      iss: "https://pds.example.test",
      sub: "did:plc:alice",
      iat: 1,
      exp: 2
    });
    const proof = jwt({
      htm: "POST",
      htu: "https://pds.example.test/",
      iat: 1
    });
    const assertion = jwt({ iss: "https://app.example.test", iat: 1 });
    const secrets = [
      access,
      proof,
      assertion,
      SIGNATURE,
      "cookie-that-must-never-be-kept",
      "password-that-must-never-be-kept",
      "code-that-must-never-be-kept",
      "query-code-that-must-never-be-kept",
      "response-cookie-that-must-never-be-kept"
    ];

    terrarium.mount("secrets.example.test", async () =>
      Response.json(
        { error: "AuthRequired", message: "Not today." },
        {
          status: 401,
          headers: {
            "set-cookie": "sid=response-cookie-that-must-never-be-kept"
          }
        }
      )
    );

    const response = await terrarium.fetch(
      new Request(
        "https://secrets.example.test/oauth/token?code=query-code-that-must-never-be-kept&client_id=app",
        {
          method: "POST",
          headers: {
            authorization: `DPoP ${access}`,
            dpop: proof,
            cookie: "session=cookie-that-must-never-be-kept",
            "content-type": "application/x-www-form-urlencoded"
          },
          body: new URLSearchParams({
            client_assertion: assertion,
            password: "password-that-must-never-be-kept",
            code: "code-that-must-never-be-kept"
          }).toString()
        }
      )
    );

    expect(response.status).toBe(401);

    const listed = await terrarium.events.list({
      component: "app:secrets.example.test"
    });
    const full = await terrarium.events.get(listed[0]?.seq ?? 0);
    const summary = await terrarium.events.summary();

    terrarium.events.flush();

    const kept = [
      JSON.stringify(await terrarium.events.list({ limit: 10_000 })),
      JSON.stringify(full),
      JSON.stringify(summary),
      ...listed.map(formatEvent),
      await readFile(join(dir, "events.jsonl"), "utf8")
    ].join("\n");

    for (const secret of secrets) {
      expect(kept).not.toContain(secret);
    }

    expect(full).toMatchObject({
      data: {
        auth: {
          scheme: "DPoP",
          token: { iss: "https://pds.example.test", sub: "did:plc:alice" },
          dpop: { iat: 1 },
          assertion: { iss: "https://app.example.test" },
          cookie: true
        }
      },
      detail: {
        query: { code: "[redacted]", client_id: "app" },
        requestHeaders: {
          authorization: "DPoP [redacted]",
          dpop: "[redacted]",
          cookie: "[redacted]"
        },
        responseHeaders: { "set-cookie": "[redacted]" },
        body: '{"error":"AuthRequired","message":"Not today."}'
      }
    });
  });

  // Recording a refusal reads its body, and a reader waiting on that read would get a stream late, or a socket never: the log reads a copy, alongside.
  it("leaves a refusal's body to stream to its caller as it comes", async () => {
    const { promise: held, resolve: release } = Promise.withResolvers<true>();
    const encoder = new TextEncoder();

    terrarium.mount(
      "slow.example.test",
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(encoder.encode("the start, "));
              await held;
              controller.enqueue(encoder.encode("then the rest"));
              controller.close();
            }
          }),
          { status: 500 }
        )
    );

    // Answered before the body has finished: the log hasn't waited on it.
    const response = await terrarium.fetch(
      new Request("https://slow.example.test/")
    );
    const reader = (response.body ?? new ReadableStream()).getReader();
    const first = await reader.read();

    expect(new TextDecoder().decode(first.value)).toBe("the start, ");
    release(true);

    const [refusal] = await terrarium.events.list({
      component: "app:slow.example.test"
    });

    expect(refusal?.kind === "request" && refusal.data.error).toEqual({
      message: "the start, then the rest"
    });
  });

  // A request that went nowhere, or to the real network when it shouldn't have, is otherwise silent: where each went is the first thing to know.
  it("says where each request went: a service, nothing, refused, or the network", async () => {
    const local: Server = createServer((_, answer) => {
      answer.end("from this machine");
    });

    await new Promise<void>((resolve) => {
      local.listen(0, "127.0.0.1", resolve);
    });

    const address = local.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const mark = terrarium.events.mark("where it went");

    try {
      await terrarium.fetch(
        new Request("https://plc.directory/did:plc:aaaaaaaaaaaaaaaaaaaaaaaa")
      );
      await terrarium.fetch(new Request("https://nowhere.test/"));
      await terrarium.fetch(
        new Request(
          "https://cloudflare-dns.com/dns-query?name=_atproto.nobody.test&type=TXT"
        )
      );

      const worker = outbound(terrarium, {
        unowned: "refuse",
        from: "worker:app"
      });
      const leaky = outbound(terrarium, { from: "worker:app" });

      expect(
        (await worker(new WorkerRequest("https://example.com/"))).status
      ).toBe(502);
      await expect(
        (
          await leaky(new WorkerRequest(`http://127.0.0.1:${String(port)}/`))
        ).text()
      ).resolves.toBe("from this machine");
    } finally {
      local.close();
    }

    const requests = await terrarium.events.list({
      since: mark.seq,
      kinds: ["request"]
    });

    expect(
      requests.map((event) =>
        event.kind === "request"
          ? [event.from, event.to, event.data.status, event.failed ?? false]
          : []
      )
    ).toEqual([
      [undefined, "plc", 404, true],
      [undefined, "none", 502, true],
      [undefined, "identity", 200, false],
      ["worker:app", "refused", 502, true],
      ["worker:app", "network", 200, false]
    ]);
    expect(requests[2]).toMatchObject({
      data: { lookup: { name: "_atproto.nobody.test", did: null } }
    });
  });

  // An operation the directory refused says why only in a body the code that sent it may not show; the log keeps the reason.
  it("records the PLC directory's refusals, with its reason", async () => {
    await terrarium.fetch(
      new Request("https://plc.directory/did:plc:aaaaaaaaaaaaaaaaaaaaaaaa", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "create", prev: null, sig: "x" })
      })
    );

    const [refused] = await terrarium.events.list({ kinds: ["plc"] });

    expect(refused).toMatchObject({
      to: "plc",
      failed: true,
      data: {
        did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
        op: "create",
        error: expect.stringMatching(/^Not a valid operation/u)
      }
    });
  });

  // A test asks about what it caused, not about everything before it: between its marks, and summed up, so a long run costs a reader a few lines.
  it("reads since a mark or between two, and sums up what happened there", async () => {
    terrarium.events.mark("test starts");
    await terrarium.fetch(new Request("https://plc.directory/_health"));
    await terrarium.fetch(new Request("https://nowhere.test/one"));
    terrarium.events.mark("test ends");
    await terrarium.fetch(new Request("https://nowhere.test/after"));

    const between = await terrarium.events.list({
      since: "test starts",
      until: "test ends"
    });
    const summary = await terrarium.events.summary({ since: "test starts" });

    expect(between.map((event) => event.kind)).toEqual(["request", "request"]);
    expect(summary).toMatchObject({
      events: 4,
      requests: { total: 3, failed: 2, network: 0, refused: 0 },
      failed: 2,
      marks: [{ label: "test ends" }]
    });
    expect(
      summary.failures.map(
        (event) => event.kind === "request" && event.data.url
      )
    ).toEqual(["https://nowhere.test/one", "https://nowhere.test/after"]);
    expect(formatSummary(summary)).toContain("requests: 3, 2 failed");
    await expect(
      terrarium.events.list({ since: "never dropped" })
    ).rejects.toThrow("There's no mark called never dropped.");
  });

  // Every DPoP client is refused once by each server, for its nonce, and every lookup of what isn't there is answered 4xx. Marked as failures, they led the evidence of every failing test, and a passing run had 27 of them, so the refusal that mattered was the one nobody read. But only what is certainly the protocol's own: a token refused before it ran out is a mistake someone has to see.
  it("tells what the protocol expects to be refused from what went wrong, and still lists it", async () => {
    const now = Math.floor(Date.now() / 1000);
    const ask = async (
      path: string,
      status: number,
      body: object | string,
      token?: string
    ): Promise<void> => {
      const unmount = terrarium.mount("answers.example.test", async () =>
        typeof body === "string"
          ? new Response(body, { status })
          : Response.json(body, { status })
      );

      await terrarium.fetch(
        new Request(`https://answers.example.test${path}`, {
          ...(token !== undefined && {
            headers: { authorization: `DPoP ${token}` }
          })
        })
      );
      unmount();
    };
    const expired = jwt({ iat: now - 120, exp: now - 60 });
    const live = jwt({ iat: now, exp: now + 60 });
    const handle = "/xrpc/com.atproto.identity.resolveHandle";

    terrarium.events.mark("as the protocol expects");
    await ask("/oauth/token", 400, { error: "use_dpop_nonce" });
    await ask("/xrpc/a.b.c", 401, { error: "use_dpop_nonce" });
    await ask("/xrpc/a.b.c", 400, { error: "ExpiredToken" }, expired);
    await ask("/xrpc/a.b.c", 401, { error: "invalid_token" }, expired);
    await ask("/xrpc/a.b.c", 400, { error: "RecordNotFound" });
    await ask(handle, 400, {
      error: "InvalidRequest",
      message: "Unable to resolve handle"
    });
    await ask("/.well-known/atproto-did", 404, "User not found");
    await terrarium.fetch(
      "https://jetstream2.us-east.bsky.network/xrpc/network.bsky.jetstream.subscribeEvents"
    );
    terrarium.events.mark("as it doesn't");
    await ask("/xrpc/a.b.c", 401, { error: "InvalidToken" }, live);
    await ask("/xrpc/a.b.c", 401, { error: "InvalidToken" }, "opaque");
    await ask("/xrpc/a.b.c", 401, { error: "AuthMissing" }, expired);
    await ask("/xrpc/a.b.c", 500, { error: "RecordNotFound" });
    await ask("/xrpc/a.b.c", 404, "Not found");
    await ask(handle, 400, {
      error: "InvalidRequest",
      message: "handle must be a valid handle"
    });

    const since = "as the protocol expects";
    const until = "as it doesn't";
    const expected = await terrarium.events.list({ since, expected: true });
    const summary = await terrarium.events.summary({ since });

    expect(expected.map((event) => event.expected)).toEqual([
      "use_dpop_nonce",
      "use_dpop_nonce",
      "ExpiredToken",
      "ExpiredToken",
      "RecordNotFound",
      "HandleNotFound",
      "HandleNotFound",
      "UpgradeRequired"
    ]);
    await expect(
      terrarium.events.list({ since, until, failed: true })
    ).resolves.toEqual([]);
    // One or the other, never both: every refusal is counted once.
    await expect(
      terrarium.events.list({ since: until, failed: true })
    ).resolves.toHaveLength(6);
    expect(summary).toMatchObject({
      requests: { total: 14, failed: 6 },
      failed: 6,
      expected: {
        use_dpop_nonce: 2,
        ExpiredToken: 2,
        RecordNotFound: 1,
        HandleNotFound: 2,
        UpgradeRequired: 1
      }
    });
    expect(formatSummary(summary)).toContain(
      "refused as the protocol expects: 2 use_dpop_nonce, 2 ExpiredToken, 1 RecordNotFound, 2 HandleNotFound, 1 UpgradeRequired"
    );

    // And over the control API, where the CLI and an agent ask.
    const lines = await (
      await control(terrarium)(
        new Request(
          `http://127.0.0.1:2580/events?since=${encodeURIComponent(since)}&expected=1&format=text`
        )
      )
    ).text();

    expect(lines.split("\n")).toHaveLength(8);
    expect(lines).toMatch(
      /^#\d+ \S+ ~ request \?→app:answers\.example\.test GET .* 400 .*use_dpop_nonce/u
    );
  });

  // The log records a request once it's answered, so one the sandbox never answered left no trace at all, and a test that hung on it read as a clean run until it timed out. What's still waiting has to be visible, with how long, and gone once answered; the summary names it only once it has waited longer than an ordinary request ever takes, so it stays a few lines.
  it("lists a request still waiting for its answer, with how long it has waited, until it's answered", async () => {
    const { promise: held, resolve: answer } =
      Promise.withResolvers<Response>();

    terrarium.mount("waits.example.test", async () => held);

    const response = terrarium.fetch(
      new Request("https://waits.example.test/feed"),
      { from: "msw" }
    );

    await expect
      .poll(() => terrarium.events.inFlight())
      .toEqual([
        expect.objectContaining({
          from: "msw",
          to: "app:waits.example.test",
          method: "GET",
          url: "https://waits.example.test/feed",
          phase: "waiting",
          ms: expect.any(Number)
        })
      ]);
    // Young enough to be any request: not one to tell a reader about.
    await expect(terrarium.events.summary()).resolves.toMatchObject({
      inFlight: { waiting: 0, answered: 0, oldest: [] }
    });

    await sleep(2100);

    const summary = await terrarium.events.summary();

    expect(summary.inFlight).toMatchObject({
      waiting: 1,
      answered: 0,
      oldest: [{ phase: "waiting", url: "https://waits.example.test/feed" }]
    });
    expect(summary.inFlight.oldest[0]?.ms).toBeGreaterThan(2000);
    expect(formatSummary(summary)).toMatch(
      /^in flight over 2s: 1 waiting for an answer:\nwaiting for 2\.\ds: msw→app:waits\.example\.test GET waits\.example\.test\/feed$/mu
    );

    answer(new Response("at last"));
    await expect((await response).text()).resolves.toBe("at last");
    expect(terrarium.events.inFlight()).toEqual([]);
  });

  // Keeping track of what's in flight is in every request's path: if it could make one request wait on another, a stall would spread to everything behind it, and the record of a hang would make hangs of its own.
  it("answers another request while many are still waiting, without waiting on them", async () => {
    const { promise: released, resolve: release } =
      Promise.withResolvers<true>();

    terrarium.mount("stalls.example.test", async () => {
      await released;

      return new Response("late");
    });

    const stalled = Array.from({ length: 500 }, async (_, at) =>
      terrarium.fetch(new Request(`https://stalls.example.test/${String(at)}`))
    );

    await expect.poll(() => terrarium.events.inFlight()).toHaveLength(500);

    const started = performance.now();
    const other = await terrarium.fetch(
      new Request("https://plc.directory/_health")
    );

    expect(other.status).toBe(200);
    // Answered past them, while every one of them is still waiting.
    expect(performance.now() - started).toBeLessThan(1000);
    expect(terrarium.events.inFlight()).toHaveLength(500);

    release(true);
    await Promise.all(stalled);
    expect(terrarium.events.inFlight()).toEqual([]);
  });

  // The CLI and an MCP tool read the log over the control API: each question they ask has to be one call.
  it("answers over the control API: a filtered list as lines, one event in full, a summary, and marks", async () => {
    const api = control(terrarium);
    const ask = async (path: string, init?: RequestInit): Promise<Response> =>
      api(new Request(`http://127.0.0.1:2580${path}`, init));

    const marked = await ask("/events/marks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label: "over the api" })
    });

    expect(marked.status).toBe(201);
    await terrarium.fetch(new Request("https://nowhere.test/api"), {
      from: "msw"
    });

    const lines = await (
      await ask("/events?since=over%20the%20api&failed=1&format=text")
    ).text();
    const [line] = lines.split("\n");
    const seq = Number(/^#(?<seq>\d+)/u.exec(line ?? "")?.groups?.["seq"]);
    const full = (await (
      await ask(`/events/${String(seq)}`)
    ).json()) as TerrariumEvent;

    expect(lines.split("\n")).toHaveLength(1);
    expect(line).toMatch(
      /^#\d+ \d\d:\d\d:\d\d\.\d{3} ! request msw→none GET nowhere\.test\/api 502 /u
    );
    expect(full).toMatchObject({
      seq,
      detail: {
        requestHeaders: {},
        body: "Terrarium has no service at https://nowhere.test."
      }
    });
    await expect(
      (await ask("/events/summary?since=over%20the%20api&format=text")).text()
    ).resolves.toContain("requests: 1, 1 failed");
    expect((await ask("/events?kind=nonsense")).status).toBe(400);
    expect((await ask("/events/999999")).status).toBe(404);
  });
});

describe("the event log of a sandbox started again from its directory", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "terrarium-events-again-"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  // A sandbox that crashed, or was stopped, still has to say what happened before it stopped, and a mark made before then still has to mean the same events.
  it("keeps what it recorded, and goes on from the same seq", async () => {
    const first = await createTerrarium({ dir });
    const mark = first.events.mark("before the restart");

    await first.fetch(new Request("https://nowhere.test/before"));
    await first.dispose();

    await using again = await createTerrarium({ dir });
    const kept = await again.events.list({ since: "before the restart" });

    expect(kept[0]).toMatchObject({
      kind: "request",
      data: { url: "https://nowhere.test/before" }
    });
    expect(kept.at(-1)).toMatchObject({
      from: "terrarium",
      data: { state: "ready" }
    });
    expect(kept.every((event, at) => event.seq === mark.seq + at + 1)).toBe(
      true
    );
  });
});

// A test's temporary `dir` is removed once its sandbox is disposed, and another sandbox may have a kept one by then. An answer's reason can still be on its way: written as it came, it failed where nothing could catch it, and a run whose every test had passed went red.
describe("the event log of a sandbox that has been disposed", () => {
  it("keeps what comes late to be read, and writes nothing more to a directory that's no longer its own", async () => {
    const dir = await mkdtemp(join(tmpdir(), "terrarium-events-over-"));
    const terrarium = await createTerrarium({ dir });
    const rest = Promise.withResolvers<undefined>();

    terrarium.mount(
      "slow.example.test",
      async () =>
        new Response(
          new ReadableStream({
            async start(controller) {
              await rest.promise;
              controller.enqueue(new TextEncoder().encode("too late"));
              controller.close();
            }
          }),
          { status: 400 }
        )
    );

    const response = await terrarium.fetch(
      new Request("https://slow.example.test/")
    );

    await terrarium.dispose();

    const file = join(dir, "events.jsonl");
    const kept = await readFile(file, "utf8");

    rest.resolve(undefined);
    await expect(response.text()).resolves.toBe("too late");
    await expect
      .poll(async () => terrarium.events.list({ kinds: ["request"] }))
      .toMatchObject([{ data: { url: "https://slow.example.test/" } }]);
    // Past the write that would have followed.
    await sleep(50);
    await expect(readFile(file, "utf8")).resolves.toBe(kept);
    await rm(dir, { recursive: true, maxRetries: 5 });
  });

  // A disk that's full, or a directory removed from under a sandbox still in use, costs what the file would have kept. It isn't the process's end, which would take the sandbox and the test run with it.
  it("says once that its file can't be written, and goes on in memory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "terrarium-events-unwritten-"));
    const file = join(dir, "events.jsonl");
    const log = createEventLog(file);
    const said = vi.spyOn(console, "error").mockReturnValue(undefined);

    try {
      await rm(dir, { recursive: true, maxRetries: 5 });
      log.mark("first");
      await sleep(50);
      log.mark("second");
      await sleep(50);

      expect(said.mock.calls).toEqual([
        [expect.stringContaining(`Terrarium couldn't write to ${file}`)]
      ]);
      await expect(log.list()).resolves.toHaveLength(2);

      // Nothing was lost to a failure that passes.
      await mkdir(dir);
      log.mark("third");
      log.closeFile();
      expect((await readFile(file, "utf8")).split("\n")).toHaveLength(4);
    } finally {
      said.mockRestore();
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});

// A long run makes more events than the log keeps, and a test's mark can fall out of it. A reader asking since that mark must hear that what it asked for is gone, rather than take what's left for all of it, or be told the mark never was.
describe("an event log that has dropped what a mark pointed at", () => {
  it("says the events since the mark are no longer kept", async () => {
    const log = createEventLog();
    const mark = log.mark("long ago");

    for (let at = 0; at < 11_000; at++) {
      log.record({
        kind: "output",
        from: "pds:alice",
        data: { stream: "stdout", line: "busy" }
      });
    }

    const summary = await log.summary({ since: mark.seq });

    expect(summary.events).toBe(10_000);
    expect(summary.dropped).toBe(1000);
    expect(formatSummary(summary)).toContain(
      "dropped: the 1000 events before #1002 are no longer kept: the log keeps the last 10,000"
    );
    await expect(log.list({ since: "long ago" })).rejects.toThrow(
      "There's no mark called long ago in the log, which keeps the last 10,000 events (from #1002 now): it may have been dropped."
    );
  });
});

const worker = {
  script: fileURLToPath(
    new URL("./fixtures/group-host/index.js", import.meta.url)
  ),
  compatibilityDate: "2026-09-01",
  durableObjects: { COUNT: "Count" },
  r2Buckets: ["FILES"],
  secrets: ["KEY"]
};

/** A process standing where a group host's console would (`fixtures/group-host/process.js`): it says it's listening, on stdout. */
const PROCESS = [
  process.execPath,
  fileURLToPath(new URL("./fixtures/group-host/process.js", import.meta.url))
];

describe("the event log of a sandbox with hosts", () => {
  let terrarium: Terrarium;

  beforeAll(async () => {
    terrarium = await createTerrarium({
      groupHost: { worker, console: PROCESS }
    });
  }, 120_000);

  afterAll(async () => {
    await terrarium?.dispose();
  }, PROCESS_HOOK_MS);

  // What a component printed, and when it started, were each somewhere else, or nowhere: in the log, each says which component it was.
  it("records each component starting, and what it prints, tagged with it", async () => {
    const lifecycle = await terrarium.events.list({
      kinds: ["lifecycle"],
      limit: 1000
    });
    const output = await terrarium.events.list({
      kinds: ["output"],
      component: "console:groups"
    });

    const told = lifecycle.flatMap((event) =>
      event.kind === "lifecycle" ? [[event.from, event.data.state]] : []
    );
    const of = (component: string): unknown[] =>
      told.filter(([from]) => from === component).map(([, state]) => state);

    // Started together, their events interleave: each still says which component it's about, in that component's own order, between the sandbox's starting and ready.
    expect(told[0]).toEqual(["terrarium", "starting"]);
    expect(told.at(-1)).toEqual(["terrarium", "ready"]);
    expect(told).toHaveLength(7);
    expect({
      host: of("host:groups"),
      console: of("console:groups"),
      atgrp: of("pds:atgrp")
    }).toEqual({
      host: ["starting", "ready"],
      console: ["ready"],
      atgrp: ["starting", "ready"]
    });
    expect(output).toEqual([
      expect.objectContaining({
        from: "console:groups",
        data: {
          stream: "stdout",
          line: expect.stringMatching(/^listening on \d+$/u)
        }
      })
    ]);
  });

  // A host's own requests are where it goes wrong out of sight: each says it came from the host, and one to the real network says it was refused.
  it("names the host a request came from, and refuses what's outside", async () => {
    const mark = terrarium.events.mark("the host asks");

    await terrarium.fetch(
      new Request("https://groups.terrarium.test/xrpc/outside")
    );

    const requests = await terrarium.events.list({
      since: mark.seq,
      kinds: ["request"]
    });

    expect(
      requests.map(
        (event) =>
          event.kind === "request" && [event.from, event.to, event.data.url]
      )
    ).toEqual([
      ["host:groups", "refused", "https://example.com/"],
      [undefined, "host:groups", "https://groups.terrarium.test/xrpc/outside"]
    ]);
  });

  // Which events a host put on its firehose, in what order, and what Jetstream did with each, once took a firehose opened on a fixed port to find out.
  it("records what each host's firehose said and what Jetstream did with it", async () => {
    const alice = await terrarium.createAccount({ name: "alice" });
    const note = { collection: "com.example.note", record: { text: "hi" } };
    const heard = async (): Promise<string[]> =>
      (
        await terrarium.events.list({
          component: "pds:alice",
          kinds: ["firehose"],
          limit: 1000
        })
      ).flatMap((event) =>
        event.kind === "firehose" && event.data.type === "#commit"
          ? [
              `${event.data.ops?.[0]?.split("/")[0] ?? ""} ${event.data.jetstream}`
            ]
          : []
      );

    await terrarium.seed("alice", [note]);
    await expect.poll(heard).toEqual(["create com.example.note delivered"]);
    terrarium.jetstream.pause();
    await terrarium.seed("alice", [note]);
    await expect.poll(heard).toHaveLength(2);
    terrarium.jetstream.resume();
    terrarium.jetstream.ignore(alice.did);
    await terrarium.seed("alice", [note]);
    await expect.poll(heard).toHaveLength(3);
    terrarium.jetstream.heed(alice.did);

    await expect(heard()).resolves.toEqual([
      "create com.example.note delivered",
      "create com.example.note held",
      "create com.example.note ignored"
    ]);
    await expect(
      terrarium.events.list({ kinds: ["jetstream"] })
    ).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ data: { action: "paused" } }),
        expect.objectContaining({ data: { action: "resumed", released: 1 } }),
        expect.objectContaining({ data: { action: "ignored", did: alice.did } })
      ])
    );
    await expect(
      terrarium.events.list({ kinds: ["plc"], component: "plc" })
    ).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          data: { did: alice.did, op: "plc_operation" }
        })
      ])
    );
  });
});

// A Worker's output is recorded, and still printed, but through this process's `console`, as Miniflare prints it. Written straight to the process's streams it went round the test runner, and a passing suite printed every Worker's warnings: a consumer's passing run went from 9 lines to 173.
describe("a Worker's output, passed on", () => {
  it("is printed through console, which a test runner manages, and never straight to the process's streams", () => {
    const reported: unknown[] = [];
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const stderr = vi.spyOn(process.stderr, "write");
    const stdout = vi.spyOn(process.stdout, "write");

    try {
      const logs = workerdLogs((event) => {
        reported.push(event);
      });

      logs({ level: "warn", message: "an RPC stub was not disposed" });
      logs({ level: "info", message: "listening" });

      expect(reported).toEqual([
        {
          kind: "output",
          data: { stream: "stderr", line: "an RPC stub was not disposed" }
        },
        { kind: "output", data: { stream: "stdout", line: "listening" } }
      ]);
      expect(error).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("an RPC stub was not disposed")
      );
      expect(log).toHaveBeenCalledExactlyOnceWith("listening");
      expect(stderr).not.toHaveBeenCalled();
      expect(stdout).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });
});
