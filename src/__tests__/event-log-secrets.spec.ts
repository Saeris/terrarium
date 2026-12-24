import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import {
  createEventLog,
  formatEvent,
  observe,
  outputLines,
  reporter,
  type EventLog,
  type RequestDetail,
  type TerrariumEvent
} from "../events";

/**
 * The README tells people to upload `events.jsonl` when a CI job fails, where on a public repository anyone can download it, and says it keeps no secrets. With `unowned` left at `network`, requests to real services pass through the same log with real credentials on them, so what it keeps has to be what's known to be safe, not everything but what somebody thought to name. And it still has to say why a request failed, or there's no reason to upload it.
 */

/** What stands for a secret wherever one goes: short, and shaped like nothing, so only where it was can tell that it's one. */
const SECRET = "hunter2-kept";

/** A token by its shape alone: 43 characters of base64url, as a random 32 bytes are. */
const OPAQUE = "q7Vd0ZkX3mPp9sLwT2bNfRjYc8HgUe5aKiOo1xCvB4M";

const JWT = `${Buffer.from('{"alg":"ES256"}').toString("base64url")}.${Buffer.from('{"sub":"x"}').toString("base64url")}.c2lnbmF0dXJl`;

const REDACTED = "[redacted]";

describe("what the event log keeps", () => {
  let dir: string;
  let file: string;
  let log: EventLog;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "terrarium-event-secrets-"));
    file = join(dir, "events.jsonl");
    log = createEventLog(file);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  /** Have a request answered, and read back its event, in full. */
  const ask = async (
    url: string,
    headers: Readonly<Record<string, string>> = {},
    answer = new Response("{}")
  ): Promise<
    TerrariumEvent & { kind: "request"; detail?: RequestDetail | undefined }
  > => {
    await (
      await observe(
        log,
        new Request(url, { headers }),
        "msw",
        async (trace) => {
          trace.to = "network";

          return answer;
        }
      )
    ).text();

    const [listed] = await log.list({ limit: 1 });
    const event = await log.get(listed?.seq ?? 0);

    if (event?.kind !== "request") {
      throw new Error("The request wasn't recorded.");
    }

    return event;
  };

  /** Everything a reader can get of the log: its file, and each event's line. */
  const kept = async (): Promise<string> => {
    log.flush();

    return [
      await readFile(file, "utf8"),
      ...(await log.list({ limit: 10_000 })).map(formatEvent)
    ].join("\n");
  };

  // A header nobody thought to name is how a secret got into the file: every service names its own.
  it("keeps a header's value only when it's one known to be safe, and says any other was there", async () => {
    const { detail } = await ask(
      "https://api.example.com/",
      {
        "x-auth": SECRET,
        "x-credential": SECRET,
        "x-vercel-protection-bypass": SECRET,
        "x-forwarded-for": SECRET,
        accept: "application/json",
        "atproto-proxy": "did:web:api.bsky.app#bsky_appview",
        "user-agent": "my-app/1.0"
      },
      new Response("{}", {
        headers: {
          "x-session-id": SECRET,
          "dpop-nonce": OPAQUE,
          "retry-after": "30",
          "ratelimit-remaining": "0",
          "www-authenticate": 'DPoP error="use_dpop_nonce"'
        }
      })
    );

    await expect(kept()).resolves.not.toContain(SECRET);
    expect(detail?.requestHeaders).toEqual({
      "x-auth": REDACTED,
      "x-credential": REDACTED,
      "x-vercel-protection-bypass": REDACTED,
      "x-forwarded-for": REDACTED,
      accept: "application/json",
      "atproto-proxy": "did:web:api.bsky.app#bsky_appview",
      "user-agent": "my-app/1.0"
    });
    // A DPoP nonce is a challenge the server gives anyone who asks, worth nothing without the client's key, and a client sending a stale one shows only beside the one it was given.
    expect(detail?.responseHeaders).toMatchObject({
      "x-session-id": REDACTED,
      "dpop-nonce": OPAQUE,
      "retry-after": "30",
      "ratelimit-remaining": "0",
      "www-authenticate": 'DPoP error="use_dpop_nonce"'
    });
  });

  // Plenty of APIs take a bare key there. What comes before the first space was kept as the scheme, so the whole key was, and printed on the event's line.
  it("doesn't take a key sent as the whole authorization header for its scheme", async () => {
    const { data, detail } = await ask("https://api.example.com/", {
      authorization: SECRET
    });

    await expect(kept()).resolves.not.toContain(SECRET);
    expect(data.auth).toBeUndefined();
    expect(detail?.requestHeaders).toEqual({ authorization: REDACTED });
  });

  // An OAuth sign-in's code and state go from one page to the next in URLs, and a referrer or a redirect carries the whole of one.
  it("takes what's secret out of a URL wherever one is: the query, Referer, Location, Content-Location and Link", async () => {
    const callback = `/oauth/callback?iss=https%3A%2F%2Fpds.example.com&state=${SECRET}&code=${SECRET}`;
    const { detail } = await ask(
      `https://app.example.com/page?pass=${SECRET}&auth=${SECRET}&credential=${SECRET}&client_id=app&redirect_uri=${encodeURIComponent(`https://app.example.com/cb?code=${SECRET}`)}`,
      { referer: `https://app.example.com${callback}` },
      new Response(null, {
        status: 302,
        headers: {
          location: `${callback}#access_token=${SECRET}`,
          "content-location": `https://user:${SECRET}@app.example.com/x`,
          link: `</next?sid=${SECRET}>; rel="next"`
        }
      })
    );
    const cleaned = `/oauth/callback?iss=https%3A%2F%2Fpds.example.com&state=${REDACTED}&code=${REDACTED}`;

    await expect(kept()).resolves.not.toContain(SECRET);
    expect(detail?.query).toEqual({
      pass: REDACTED,
      auth: REDACTED,
      credential: REDACTED,
      client_id: "app",
      redirect_uri: `https://app.example.com/cb?code=${REDACTED}`
    });
    expect(detail?.requestHeaders["referer"]).toBe(
      `https://app.example.com${cleaned}`
    );
    expect(detail?.responseHeaders).toMatchObject({
      location: cleaned,
      "content-location": "https://app.example.com/x",
      link: `</next?sid=${REDACTED}>; rel="next"`
    });
  });

  // An app's own lexicon names its parameters, and what a failed call was asked is the first thing to look at: `rkey` itself was once redacted, for the `key` in it. Credentials go in an XRPC call's headers, so there only what's named or shaped like a secret is taken out.
  it("keeps what an XRPC call was asked, whatever its lexicon calls it, but for what's named or shaped like a secret", async () => {
    const { detail } = await ask(
      `https://pds.example.com/xrpc/events.example.listVenues?repo=did:plc:ewvi7nxzyoun6zhxrhs64oiz&rkey=3l2abc&author=alice.test&cid=bafyreidfayvfuwqa7qlnopdjiqrxzs6blmoeu4rujcjtnci5beludirz2a&venue=The+Crown&inviteCode=${SECRET}&sessionToken=${SECRET}&opaque=${OPAQUE}&proof=${JWT}`
    );

    expect(detail?.query).toEqual({
      repo: "did:plc:ewvi7nxzyoun6zhxrhs64oiz",
      rkey: "3l2abc",
      author: "alice.test",
      cid: "bafyreidfayvfuwqa7qlnopdjiqrxzs6blmoeu4rujcjtnci5beludirz2a",
      venue: "The Crown",
      inviteCode: REDACTED,
      sessionToken: REDACTED,
      opaque: REDACTED,
      proof: REDACTED
    });
  });

  // A URL's path is on every event's line, and some services take their token there.
  it("takes a token out of a request's path, on its line and in the file, and leaves the DIDs and CIDs", async () => {
    const { data } = await ask(
      `https://hooks.example.com/${OPAQUE}/did:plc:ewvi7nxzyoun6zhxrhs64oiz/bafyreidfayvfuwqa7qlnopdjiqrxzs6blmoeu4rujcjtnci5beludirz2a`
    );

    await expect(kept()).resolves.not.toContain(OPAQUE);
    expect(data.url).toBe(
      `https://hooks.example.com/${REDACTED}/did:plc:ewvi7nxzyoun6zhxrhs64oiz/bafyreidfayvfuwqa7qlnopdjiqrxzs6blmoeu4rujcjtnci5beludirz2a`
    );
  });

  // A refusal can hand back what it refused: only the fields XRPC and OAuth give a reason in are kept, and how many there were besides, so a reader knows to look at the service itself.
  it("keeps why a JSON refusal refused, and only counts its other fields", async () => {
    const { data, detail } = await ask(
      "https://pds.example.com/oauth/token",
      {},
      Response.json(
        {
          error: "invalid_grant",
          error_description: `Refresh token ${OPAQUE} replayed`,
          access_token: SECRET,
          session: { id: SECRET }
        },
        { status: 400 }
      )
    );

    await expect(kept()).resolves.not.toMatch(
      new RegExp(`${SECRET}|${OPAQUE}`, "u")
    );
    expect(data.error).toEqual({
      name: "invalid_grant",
      message: `Refresh token ${REDACTED} replayed`
    });
    expect(detail).toMatchObject({
      body: JSON.stringify({
        error: "invalid_grant",
        error_description: `Refresh token ${REDACTED} replayed`
      }),
      otherFields: 2
    });
  });

  // Only a refusal's first 4 KB are read, and JSON cut short doesn't parse: it isn't the text it looks like, and its reason can still be read.
  it("keeps only the reason of a JSON refusal too long to read whole", async () => {
    const { data, detail } = await ask(
      "https://pds.example.com/oauth/token",
      {},
      new Response(
        `{"error":"TooBig","message":"Far \\"too\\" big","id":"${SECRET}","rest":"${"a ".repeat(4096)}"}`,
        { status: 400 }
      )
    );

    await expect(kept()).resolves.not.toContain(SECRET);
    expect(data.error).toEqual({ name: "TooBig", message: 'Far "too" big' });
    expect(detail?.body).toBe(
      '{"error":"TooBig","message":"Far \\"too\\" big"}'
    );
  });

  // "Invalid identifier or password" in plain text is what the reader needs, so text is kept, without the tokens in it.
  it("keeps what a refusal says in plain text, without the tokens in it", async () => {
    const { data, detail } = await ask(
      "https://pds.example.com/login",
      {},
      new Response(
        `Invalid identifier or password (session ${OPAQUE}, bearer ${JWT}) for did:plc:ewvi7nxzyoun6zhxrhs64oiz`,
        { status: 401 }
      )
    );
    const said = `Invalid identifier or password (session ${REDACTED}, bearer ${REDACTED}) for did:plc:ewvi7nxzyoun6zhxrhs64oiz`;

    expect(detail?.body).toBe(said);
    expect(data.error).toEqual({ message: said });
  });

  // A server logging its requests prints their URLs, and an app logging what it was given prints the object. A stack trace, an error's code and a DID beside them are what the output is kept for.
  it("takes tokens and named secrets out of what a process prints, and leaves the rest as it was", async () => {
    const print = outputLines(reporter(log, "pds:reference"), "stderr");
    const plain = [
      "Error: connect ECONNREFUSED 127.0.0.1:2583",
      "    at Object.createOAuthAuthorizationRequestHandler (/home/runner/work/app/node_modules/@atproto/oauth-provider/dist/request/request-manager.js:120:15)",
      "{ errno: -111, code: 'ECONNREFUSED', state: 'ready' }",
      "resolved did:key:zQ3shunBKsXixLxKtC5qeSG9E4J5RkGN57im31pcTzbNQnm5w",
      "request 6f1c1c1e-54d5-4d6c-8e0b-3f2f8f1b8a11 took 12ms",
      "========================================"
    ];

    print(
      `${[
        ...plain,
        `GET /oauth/callback?code=${SECRET}&state=${SECRET} 302`,
        `fetching https://app.example.com/cb?ticket=${SECRET}`,
        `{ accessJwt: '${SECRET}', handle: 'alice.test' }`,
        `{"level":30,"password":"${SECRET}","msg":"signed in"}`,
        `API_SECRET=${SECRET}`,
        `login password="two ${SECRET}" failed`,
        `cookie: sid=${SECRET}; theme=dark`,
        `refresh-${"0123456789abcdef".repeat(4)} rotated`,
        `verified ${JWT}`
      ].join("\n")}\n`
    );

    expect(
      (await log.list()).map((event) =>
        event.kind === "output" ? event.data.line : ""
      )
    ).toEqual([
      ...plain,
      `GET /oauth/callback?code=${REDACTED}&state=${REDACTED} 302`,
      `fetching https://app.example.com/cb?ticket=${REDACTED}`,
      `{ accessJwt: '${REDACTED}', handle: 'alice.test' }`,
      `{"level":30,"password":"${REDACTED}","msg":"signed in"}`,
      `API_SECRET=${REDACTED}`,
      `login password="${REDACTED}" failed`,
      `cookie: ${REDACTED}`,
      `${REDACTED} rotated`,
      `verified ${REDACTED}`
    ]);
  });

  // A process prints what it likes, and every line of it is searched for secrets in the sandbox's own process: a line made to be slow to search would hold up every request.
  it("searches a very long line without stopping the sandbox", () => {
    const started = performance.now();

    for (const piece of [
      "eyJ",
      "a-",
      "token",
      "a=",
      "'a':'",
      '\\"',
      "https://",
      "cookie:"
    ]) {
      log.record({
        kind: "output",
        data: { stream: "stdout", line: piece.repeat(200_000) }
      });
    }

    // Tens of milliseconds each; one that looked again from every character would take minutes.
    expect(performance.now() - started).toBeLessThan(4000);
  });

  // A project that upgrades still has the file its older Terrarium wrote, and uploads that one.
  it("cleans what an older Terrarium wrote when it opens the file again", async () => {
    const old = {
      seq: 1,
      time: 1,
      kind: "request",
      from: "msw",
      to: "network",
      failed: true,
      data: {
        method: "GET",
        url: "https://api.example.com/x",
        status: 401,
        ms: 1,
        auth: { scheme: SECRET },
        error: { message: `{"access_token":"${SECRET}"}` }
      },
      detail: {
        query: { pass: SECRET, client_id: "app" },
        requestHeaders: {
          "x-auth": SECRET,
          authorization: `${SECRET} [redacted]`
        },
        responseHeaders: { location: `/cb?code=${SECRET}` },
        body: `{"error":"Nope","access_token":"${SECRET}"}`
      }
    };

    await writeFile(
      file,
      `${JSON.stringify(old)}\n${JSON.stringify({ seq: 2, time: 2, kind: "output", data: { stream: "stdout", line: `password=${SECRET}` } })}\n`
    );

    const again = createEventLog(file);

    await expect(readFile(file, "utf8")).resolves.not.toContain(SECRET);
    await expect(again.get(1)).resolves.toMatchObject({
      data: { url: "https://api.example.com/x", status: 401 },
      detail: {
        query: { pass: REDACTED, client_id: "app" },
        requestHeaders: { "x-auth": REDACTED, authorization: REDACTED },
        responseHeaders: { location: `/cb?code=${REDACTED}` },
        body: '{"error":"Nope"}',
        otherFields: 1
      }
    });

    // Opened once more, there's nothing left to change.
    const cleaned = await readFile(file, "utf8");

    createEventLog(file);
    await expect(readFile(file, "utf8")).resolves.toBe(cleaned);
  });
});
