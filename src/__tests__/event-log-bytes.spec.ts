import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from "vite-plus/test";
import {
  createEventLog,
  observe,
  reporter,
  type EventLog,
  type Trace
} from "../events";

/**
 * The event log's file is read back by a sandbox started again from its directory, and by whoever reads it themselves; its events reach a test, the CLI and an agent through `list`, `get` and `summary`. A request's detail is now worked out only when it's read, and the log reads every event through one shape, so a busy sandbox records faster: none of that may change a byte of the file or of what a reader is sent.
 */

/** What the file held, and `get` returned, for the events below before the log changed how it keeps them: these exact bytes, a line each. */
const LINES = [
  '{"seq":1,"time":1796515200000,"kind":"request","from":"msw","to":"pds:alice","data":{"method":"GET","url":"https://alice.terrarium.test/xrpc/com.atproto.repo.getRecord","xrpc":"com.atproto.repo.getRecord","status":200,"ms":0,"auth":{"scheme":"DPoP","token":{"iss":"https://alice.terrarium.test","sub":"did:plc:alice","aud":"a b","iat":1796515200,"exp":1796515260},"dpop":{"iat":1796515200},"cookie":true}},"detail":{"query":{"repo":"did:plc:alice","code":"[redacted]"},"requestHeaders":{"accept":"application/json","authorization":"DPoP [redacted]","cookie":"[redacted]","dpop":"[redacted]","x-secret-token":"[redacted]"},"responseHeaders":{"content-type":"application/json","set-cookie":"[redacted]"}}}',
  '{"seq":2,"time":1796515200000,"kind":"request","from":"playwright","to":"app:app.example.internal","failed":true,"data":{"method":"POST","url":"https://app.example.internal/oauth/token","status":400,"ms":0,"auth":{"assertion":{"iss":"https://app.example.internal","sub":"client","aud":"https://alice.terrarium.test"}},"error":{"name":"invalid_grant","message":"Bad code"}},"detail":{"requestHeaders":{"content-type":"application/x-www-form-urlencoded"},"responseHeaders":{"content-type":"application/json"},"body":"{\\"error\\":\\"invalid_grant\\",\\"error_description\\":\\"Bad code\\"}"}}',
  '{"seq":3,"time":1796515200000,"kind":"request","from":"preload","to":"identity","data":{"method":"GET","url":"https://alice.test/.well-known/atproto-did","status":200,"ms":0,"lookup":{"name":"alice.test","did":"did:plc:alice"}},"detail":{"requestHeaders":{},"responseHeaders":{"content-type":"text/plain;charset=UTF-8"}}}',
  '{"seq":4,"time":1796515200000,"kind":"request","to":"none","failed":true,"data":{"method":"GET","url":"https://nobody.terrarium.test/xrpc/x.y.z","xrpc":"x.y.z","ms":0,"error":{"name":"TypeError","message":"fetch failed"}},"detail":{"requestHeaders":{}}}',
  '{"seq":5,"time":1796515200000,"kind":"request","to":"identity","data":{"method":"GET","url":"https://dns.google/resolve","status":204,"ms":0,"lookup":{"name":"_atproto.alice.test","did":"did:plc:alice"}},"detail":{"query":{"name":"_atproto.alice.test","type":"TXT"},"requestHeaders":{},"responseHeaders":{}}}',
  '{"seq":6,"time":1796515200000,"kind":"request","from":"local","to":"plc","failed":true,"data":{"method":"GET","url":"https://plc.directory/did:plc:nobody","status":404,"ms":0,"error":{"message":"DID not registered: did:plc:nobody"}},"detail":{"requestHeaders":{},"responseHeaders":{"content-type":"text/plain;charset=UTF-8"},"body":"DID not registered: did:plc:nobody"}}',
  '{"seq":7,"time":1796515200000,"kind":"lifecycle","data":{"state":"ready","url":"http://127.0.0.1:2600"},"from":"pds:alice"}',
  '{"seq":8,"time":1796515200000,"kind":"lifecycle","failed":true,"data":{"state":"exited","code":1},"from":"pds:alice"}',
  '{"seq":9,"time":1796515200000,"kind":"output","data":{"stream":"stderr","line":"warn"},"from":"pds:alice"}',
  '{"seq":10,"time":1796515200000,"kind":"mark","data":{"label":"after requests"}}',
  '{"seq":11,"time":1796515200000,"kind":"plc","to":"plc","failed":true,"data":{"did":"did:plc:x","op":"plc_operation","error":"Invalid signature"}}',
  '{"seq":12,"time":1796515200000,"kind":"firehose","from":"pds:alice","to":"jetstream","data":{"type":"#commit","seq":3,"did":"did:plc:alice","rev":"3k","ops":["create a.b/c"],"jetstream":"delivered"}}',
  '{"seq":13,"time":1796515200000,"kind":"jetstream","from":"jetstream","data":{"action":"subscribed","filter":{"wantedDids":[]}}}'
];

/** What `summary` returned for them, before. */
const SUMMARY =
  '{"first":1,"last":13,"events":13,"kinds":{"request":6,"lifecycle":2,"output":1,"mark":1,"plc":1,"firehose":1,"jetstream":1},"requests":{"total":6,"failed":3,"network":0,"refused":0},"failed":5,"failures":[{"seq":2,"time":1796515200000,"kind":"request","from":"playwright","to":"app:app.example.internal","failed":true,"data":{"method":"POST","url":"https://app.example.internal/oauth/token","status":400,"ms":0,"auth":{"assertion":{"iss":"https://app.example.internal","sub":"client","aud":"https://alice.terrarium.test"}},"error":{"name":"invalid_grant","message":"Bad code"}}},{"seq":4,"time":1796515200000,"kind":"request","to":"none","failed":true,"data":{"method":"GET","url":"https://nobody.terrarium.test/xrpc/x.y.z","xrpc":"x.y.z","ms":0,"error":{"name":"TypeError","message":"fetch failed"}}},{"seq":6,"time":1796515200000,"kind":"request","from":"local","to":"plc","failed":true,"data":{"method":"GET","url":"https://plc.directory/did:plc:nobody","status":404,"ms":0,"error":{"message":"DID not registered: did:plc:nobody"}}},{"seq":8,"time":1796515200000,"kind":"lifecycle","failed":true,"data":{"state":"exited","code":1},"from":"pds:alice"},{"seq":11,"time":1796515200000,"kind":"plc","to":"plc","failed":true,"data":{"did":"did:plc:x","op":"plc_operation","error":"Invalid signature"}}],"marks":[{"seq":10,"label":"after requests"}],"inFlight":{"waiting":0,"answered":0,"oldest":[]}}';

const jwt = (claims: object): string =>
  `${Buffer.from(JSON.stringify({ alg: "ES256K" })).toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.c2ln`;

/** An answer from `to`, with a lookup's result when it was one. */
const answered =
  (response: Response, to: string, lookup?: Trace["lookup"]) =>
  async (trace: Trace): Promise<Response> => {
    trace.to = to;

    if (lookup) {
      trace.lookup = lookup;
    }

    return response;
  };

/** A request of each kind the log records differently, each recorded before the next, then every other kind of event. */
const happen = async (log: EventLog): Promise<void> => {
  // Recorded once each refusal's body has been read.
  const settle = async (): Promise<unknown> => log.list();

  await observe(
    log,
    new Request(
      "https://alice.terrarium.test/xrpc/com.atproto.repo.getRecord?repo=did:plc:alice&code=secret",
      {
        headers: {
          authorization: `DPoP ${jwt({ iss: "https://alice.terrarium.test", sub: "did:plc:alice", aud: ["a", "b"], exp: 1_796_515_260, iat: 1_796_515_200 })}`,
          dpop: jwt({ iat: 1_796_515_200 }),
          cookie: "a=b",
          "x-secret-token": "t",
          accept: "application/json"
        }
      }
    ),
    "msw",
    answered(
      new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json", "set-cookie": "s=1" }
      }),
      "pds:alice"
    )
  );
  await settle();
  await (
    await observe(
      log,
      new Request("https://app.example.internal/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `grant_type=authorization_code&client_assertion=${jwt({ iss: "https://app.example.internal", sub: "client", aud: "https://alice.terrarium.test" })}`
      }),
      "playwright",
      answered(
        new Response(
          '{"error":"invalid_grant","error_description":"Bad code"}',
          { status: 400, headers: { "content-type": "application/json" } }
        ),
        "app:app.example.internal"
      )
    )
  ).text();
  await settle();
  await (
    await observe(
      log,
      new Request("https://alice.test/.well-known/atproto-did"),
      "preload",
      answered(new Response("did:plc:alice\n"), "identity")
    )
  ).text();
  await settle();
  await expect(
    observe(
      log,
      new Request("https://nobody.terrarium.test/xrpc/x.y.z"),
      undefined,
      async () => {
        throw new TypeError("fetch failed");
      }
    )
  ).rejects.toThrow("fetch failed");
  await settle();
  await observe(
    log,
    new Request("https://dns.google/resolve?name=_atproto.alice.test&type=TXT"),
    undefined,
    answered(new Response(null, { status: 204 }), "identity", {
      name: "_atproto.alice.test",
      did: "did:plc:alice"
    })
  );
  await settle();
  await (
    await observe(
      log,
      new Request("https://plc.directory/did:plc:nobody"),
      "local",
      answered(
        new Response("DID not registered: did:plc:nobody", { status: 404 }),
        "plc"
      )
    )
  ).text();
  await settle();

  const report = reporter(log, "pds:alice");

  report({
    kind: "lifecycle",
    data: { state: "ready", url: "http://127.0.0.1:2600" }
  });
  report({
    kind: "lifecycle",
    failed: true,
    data: { state: "exited", code: 1 }
  });
  report({ kind: "output", data: { stream: "stderr", line: "warn" } });
  log.mark("after requests");
  log.record({
    kind: "plc",
    to: "plc",
    failed: true,
    data: { did: "did:plc:x", op: "plc_operation", error: "Invalid signature" }
  });
  log.record({
    kind: "firehose",
    from: "pds:alice",
    to: "jetstream",
    data: {
      type: "#commit",
      seq: 3,
      did: "did:plc:alice",
      rev: "3k",
      ops: ["create a.b/c"],
      jetstream: "delivered"
    }
  });
  log.record({
    kind: "jetstream",
    from: "jetstream",
    data: { action: "subscribed", filter: { wantedDids: [] } }
  });
};

/** A line as `list` and `summary` give it: without its detail. */
const listed = (line: string): string => {
  const { detail: _, ...rest } = JSON.parse(line);

  return JSON.stringify(rest);
};

describe("the event log, as it's written and read", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "terrarium-event-bytes-"));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-06T00:00:00.000Z"));
    vi.spyOn(performance, "now").mockReturnValue(1000);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("writes the same bytes to its file, and gives readers the same events, as before", async () => {
    const file = join(dir, "events.jsonl");
    const log = createEventLog(file);

    await happen(log);

    const list = await log.list({ limit: 100 });
    const got = await Promise.all(list.map(async ({ seq }) => log.get(seq)));
    const summary = await log.summary();

    log.flush();

    await expect(readFile(file, "utf8")).resolves.toBe(
      LINES.map((line) => `${line}\n`).join("")
    );
    expect(got.map((event) => JSON.stringify(event))).toEqual(LINES);
    expect(list.map((event) => JSON.stringify(event))).toEqual(
      LINES.map(listed)
    );
    expect(JSON.stringify(summary)).toBe(SUMMARY);
  });

  // With no file, nothing reads a request's detail until it's asked for: it must still be what it would have been.
  it("gives the same detail when asked for it, with no file", async () => {
    const log = createEventLog();

    await happen(log);

    const got = await Promise.all(
      LINES.map(async (_, index) => log.get(index + 1))
    );

    expect(got.map((event) => JSON.stringify(event))).toEqual(LINES);
    expect(JSON.stringify(await log.summary())).toBe(SUMMARY);
  });
});
