import { spawn } from "node:child_process";
import type { IncomingMessage } from "node:http";
import { connect, createServer, Socket, type Server } from "node:net";
import { createInterface } from "node:readline";
import { buffer } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import {
  connect as tlsConnect,
  createSecureContext,
  TLSSocket
} from "node:tls";
import { fileURLToPath } from "node:url";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it
} from "vite-plus/test";
import { WebSocket } from "ws";
import { formatSummary } from "../events";
import type { Unowned } from "../hosts";
import { startProxy, type Proxy } from "../proxy";
import { createTerrarium, type Terrarium } from "../terrarium";

const JETSTREAM = "jetstream2.us-east.bsky.network";

/**
 * The proxy for browsers has to close when the sandbox does, whatever the browsers on it have left open. A program that stops the sandbox, `terrarium start` on Ctrl+C or one embedding it, waits for it to close before it goes on: a connection the proxy keeps open keeps that program waiting, for as long as a browser's left open, or forever.
 */

/** A browser's connection to the proxy, with a tunnel to `target` opened on it. Like a browser's, its side stays open after the proxy's has ended, until it gets round to closing it. */
const tunnel = async (proxy: Proxy, target: string): Promise<Socket> => {
  const { hostname, port } = new URL(proxy.url);
  const socket = connect({
    host: hostname,
    port: Number(port),
    allowHalfOpen: true
  });

  socket.on("error", () => undefined);
  socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
  await new Promise((resolve) => {
    socket.once("data", resolve);
  });
  socket.resume();

  return socket;
};

/** Somewhere outside the sandbox, which does to each connection what it's told to. */
const elsewhere = async (
  each: (socket: Socket) => void
): Promise<{ server: Server; target: string }> => {
  const server = createServer((socket) => {
    socket.on("error", () => undefined);
    each(socket);
  });
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();

      resolve(typeof address === "object" && address ? address.port : 0);
    });
  });

  return { server, target: `127.0.0.1:${String(port)}` };
};

/** Stops this thread outright, as a busy sandbox's process does: nothing it serves is read until it's done. */
const busy = (milliseconds: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
};

/** The status line of the next whole response on a connection, or why it ended first. */
const statusLine = async (socket: Socket): Promise<string> =>
  new Promise((resolve, reject) => {
    let received = "";
    const onClose = (): void => {
      reject(new Error("The connection closed before an answer."));
    };
    const onData = (chunk: Buffer): void => {
      received += chunk.toString("latin1");

      const [head = "", body = ""] = received.split("\r\n\r\n");
      const length = Number(
        /content-length: (?<length>\d+)/iu.exec(head)?.groups?.["length"] ?? 0
      );

      if (received.includes("\r\n\r\n") && body.length >= length) {
        socket.off("data", onData);
        socket.off("error", reject);
        socket.off("close", onClose);
        resolve(head.split("\r\n")[0] ?? "");
      }
    };

    socket.on("data", onData);
    socket.once("error", reject);
    socket.once("close", onClose);
  });

const closes = async (proxy: Proxy): Promise<"closed" | "still open"> =>
  Promise.race([
    (async (): Promise<"closed"> => {
      await proxy.close();

      return "closed";
    })(),
    sleep(2000, "still open" as const)
  ]);

describe("closing the proxy for browsers", () => {
  let terrarium: Terrarium;

  beforeAll(async () => {
    terrarium = await createTerrarium();
  });

  afterAll(async () => {
    await terrarium.dispose();
  });

  it("doesn't wait for a browser to close the tunnels it still has open", async () => {
    const proxy = await startProxy(terrarium, {
      host: "127.0.0.1",
      port: 0,
      upgrade: () => undefined
    });
    const quiet = await elsewhere(() => undefined);
    // One passed through to somewhere else, and one the sandbox answers in, as a browser has open to the sign-in page it's showing.
    const passedThrough = await tunnel(proxy, quiet.target);
    const decrypted = tlsConnect({
      socket: await tunnel(proxy, "plc.directory:443"),
      servername: "plc.directory",
      ca: proxy.ca
    });

    decrypted.on("error", () => undefined);
    decrypted.write("GET /_health HTTP/1.1\r\nHost: plc.directory\r\n\r\n");
    await new Promise((resolve) => {
      decrypted.once("data", resolve);
    });

    try {
      await expect(closes(proxy)).resolves.toBe("closed");
    } finally {
      passedThrough.destroy();
      decrypted.destroy();
      quiet.server.close();
    }
  });

  // Seen with Edge, which keeps connections of its own open through the proxy to Microsoft's services: some sit idle until the far end hangs up, and Edge answers each with a few bytes of TLS, its goodbye, which nothing reads.
  it("doesn't wait on a tunnel whose far end hung up, once the browser has said its last and gone", async () => {
    const proxy = await startProxy(terrarium, {
      host: "127.0.0.1",
      port: 0,
      upgrade: () => undefined
    });
    const hangsUp = await elsewhere((socket) => {
      socket.end();
    });
    const socket = await tunnel(proxy, hangsUp.target);

    await new Promise((resolve) => {
      socket.once("end", resolve);
    });
    // The proxy has let go of the far end by the time the browser closes its side.
    await sleep(100);
    socket.end("goodbye");
    await sleep(100);

    try {
      await expect(closes(proxy)).resolves.toBe("closed");
    } finally {
      socket.destroy();
      hangsUp.server.close();
    }
  });
});

describe("a proxy for a server that must stay in the sandbox", () => {
  let terrarium: Terrarium;

  beforeAll(async () => {
    terrarium = await createTerrarium();
  });

  afterAll(async () => {
    await terrarium.dispose();
  });

  // The group host's proxy: everything it asks is the sandbox's, or nowhere, so a group host built for the sandbox can't reach the real network through it.
  it("refuses, rather than tunnels, a server's connection to anywhere the sandbox doesn't own, and still answers what it does own", async () => {
    await using proxy = await startProxy(terrarium, {
      host: "127.0.0.1",
      port: 0,
      upgrade: () => undefined,
      unowned: "refuse"
    });
    let reached = false;
    const outside = await elsewhere(() => {
      reached = true;
    });
    const { hostname, port } = new URL(proxy.url);
    const refused = connect({ host: hostname, port: Number(port) });
    const answer = await new Promise<string>((resolve) => {
      refused.on("error", () => undefined);
      refused.write(
        `CONNECT ${outside.target} HTTP/1.1\r\nHost: ${outside.target}\r\n\r\n`
      );
      refused.once("data", (data: Buffer) => {
        resolve(data.toString("utf8"));
      });
    });
    const owned = tlsConnect({
      socket: await tunnel(proxy, "plc.directory:443"),
      servername: "plc.directory",
      ca: proxy.ca
    });

    owned.on("error", () => undefined);
    owned.write("GET /_health HTTP/1.1\r\nHost: plc.directory\r\n\r\n");

    try {
      expect(answer).toMatch(/^HTTP\/1\.1 502/u);
      expect(reached).toBe(false);
      await expect(
        new Promise<string>((resolve) => {
          owned.once("data", (data: Buffer) => {
            resolve(data.toString("utf8"));
          });
        })
      ).resolves.toMatch(/^HTTP\/1\.1 200/u);
    } finally {
      refused.destroy();
      owned.destroy();
      outside.server.close();
    }
  });

  // The group host's client keeps a connection through the proxy open between requests, as any HTTP client does. If the proxy closes it while a request is already waiting in it, which a Node server does when its process is busy just as the connection's idle time runs out, the request is lost: the host saw `error sending request` for a PLC lookup, after waiting out its own 10-second timeout.
  it("still answers a request sent on a connection it decrypts while the sandbox was busy past Node's keep-alive timeout", async () => {
    await using proxy = await startProxy(terrarium, {
      host: "127.0.0.1",
      port: 0,
      upgrade: () => undefined,
      unowned: "refuse"
    });
    const owned = tlsConnect({
      socket: await tunnel(proxy, "plc.directory:443"),
      servername: "plc.directory",
      ca: proxy.ca
    });

    try {
      owned.write("GET /_health HTTP/1.1\r\nHost: plc.directory\r\n\r\n");
      await expect(statusLine(owned)).resolves.toBe("HTTP/1.1 200 OK");

      const second = statusLine(owned);

      owned.write("GET /_health HTTP/1.1\r\nHost: plc.directory\r\n\r\n");
      // Longer than a Node server leaves a connection idle by default (the 5 seconds it tells clients, and 1 more to spare), with the request already waiting in it.
      busy(6500);

      await expect(second).resolves.toBe("HTTP/1.1 200 OK");
    } finally {
      owned.destroy();
    }
  }, 15_000);
});

// A page loaded through the proxy stalled until its test timed out: the sandbox had answered every request, and the log said so, but an answer was never written to the browser. Until an answer has reached the browser's connection, the request is still in flight, and has to be seen to be; a browser that goes away mid-answer is a browser going away, not a failure.
describe("an answer the proxy has yet to deliver", () => {
  let terrarium: Terrarium;
  let proxy: Proxy;
  const { promise: rest, resolve: finish } = Promise.withResolvers<true>();

  /** A browser's connection to a host through the proxy, decrypted as a browser's is. */
  const browserTo = async (host: string): Promise<TLSSocket> => {
    const browser = tlsConnect({
      socket: await tunnel(proxy, `${host}:443`),
      servername: host,
      ca: proxy.ca
    });

    browser.on("error", () => undefined);

    return browser;
  };

  beforeAll(async () => {
    terrarium = await createTerrarium();
    terrarium.mount("quick.example.test", async () => new Response("hello"));
    // Answered at once, with a body that's still coming: the proxy has the whole body before it writes, so nothing reaches the browser until it's all there. (A browser that stops reading a large body would do as well where a connection holds little unread, but this machine's loopback took 256 MB from a client reading nothing, and finished the write.)
    terrarium.mount(
      "slow.example.test",
      async () =>
        new Response(
          new ReadableStream({
            async start(controller) {
              controller.enqueue(new TextEncoder().encode("the start"));
              await rest;
              controller.close();
            }
          })
        )
    );
    proxy = await startProxy(terrarium, {
      host: "127.0.0.1",
      port: 0,
      upgrade: () => undefined
    });
  });

  afterAll(async () => {
    finish(true);
    await proxy.close();
    await terrarium.dispose();
  });

  it("is listed as answered and not delivered until it reaches the browser, and simply goes when the browser does", async () => {
    // An answer delivered: nothing left in flight once it's written.
    const quick = await browserTo("quick.example.test");

    quick.write("GET / HTTP/1.1\r\nHost: quick.example.test\r\n\r\n");
    await expect(statusLine(quick)).resolves.toBe("HTTP/1.1 200 OK");
    await expect.poll(() => terrarium.events.inFlight()).toEqual([]);
    quick.destroy();

    const browser = await browserTo("slow.example.test");

    browser.write("GET /page HTTP/1.1\r\nHost: slow.example.test\r\n\r\n");

    try {
      await expect
        .poll(() => terrarium.events.inFlight())
        .toEqual([
          expect.objectContaining({
            from: "proxy",
            to: "app:slow.example.test",
            url: "https://slow.example.test/page",
            phase: "answered",
            seq: expect.any(Number)
          })
        ]);

      await sleep(2100);

      // Its event says it was answered; only what's in flight says it never arrived.
      const summary = await terrarium.events.summary();

      expect(summary.requests.failed).toBe(0);
      expect(formatSummary(summary)).toMatch(
        /^in flight over 2s: 1 answered but not delivered:\n#\d+ answered, not delivered for 2\.\ds: proxy→app:slow\.example\.test GET slow\.example\.test\/page$/mu
      );
    } finally {
      // Gone mid-answer, as a browser that navigates away goes.
      browser.destroy();
    }

    await expect.poll(() => terrarium.events.inFlight()).toEqual([]);
    await expect(
      terrarium.events.list({ failed: true, limit: 1000 })
    ).resolves.toEqual([]);
  }, 15_000);

  // A firehose, a Jetstream subscription or a WebSocket is open for as long as its reader wants it: it's not waiting on anything, and listing one as stuck would bury the request that is.
  it("never lists a long-lived stream: a firehose, a subscription, a WebSocket or a streamed body", async () => {
    // Its PDS's firehose, which the sandbox follows for as long as the account is there.
    await terrarium.createAccount({ name: "streams" });

    // A WebSocket to Jetstream, through the proxy, as a browser opens one.
    const socket = await tunnel(proxy, `${JETSTREAM}:443`);
    const subscriber = new WebSocket(`wss://${JETSTREAM}/subscribe`, {
      createConnection: () =>
        tlsConnect({ socket, servername: JETSTREAM, ca: proxy.ca })
    });

    await new Promise((resolve, reject) => {
      subscriber.once("open", resolve);
      subscriber.once("error", reject);
    });

    // A Jetstream subscription in the sandbox, as a Worker's is.
    const jetstream = terrarium.connect(`wss://${JETSTREAM}/subscribe`);

    // A body that streams for as long as its reader reads, answered once its headers are.
    terrarium.mount(
      "events.example.test",
      async () =>
        new Response(new ReadableStream({ start: () => undefined }), {
          headers: { "content-type": "text/event-stream" }
        })
    );

    const streamed = await terrarium.fetch(
      new Request("https://events.example.test/")
    );

    try {
      await sleep(2100);

      expect(terrarium.events.inFlight()).toEqual([]);
      await expect(terrarium.events.summary()).resolves.toMatchObject({
        inFlight: { waiting: 0, answered: 0, oldest: [] }
      });
    } finally {
      subscriber.terminate();
      jetstream.close();
      await streamed.body?.cancel();
    }
  }, 30_000);
});

describe("jetstream through the proxy for browsers", () => {
  // As Bluesky's does, so a client that reads the refusal reads the same one here, and a page's socket fails to open rather than opening and closing.
  it("refuses a cursor older than it keeps before the socket opens", async () => {
    await using terrarium = await createTerrarium();
    await using proxy = await startProxy(terrarium, {
      host: "127.0.0.1",
      port: 0,
      upgrade: () => {
        throw new Error("It opened.");
      }
    });
    const socket = await tunnel(proxy, `${JETSTREAM}:443`);
    const subscriber = new WebSocket(
      `wss://${JETSTREAM}/xrpc/network.bsky.jetstream.subscribeEvents?cursor=0`,
      {
        createConnection: () =>
          tlsConnect({ socket, servername: JETSTREAM, ca: proxy.ca })
      }
    );
    const refused = await new Promise<IncomingMessage>((resolve, reject) => {
      subscriber.once("unexpected-response", (_, response) => {
        resolve(response);
      });
      subscriber.once("error", reject);
    });

    expect(refused.statusCode).toBe(400);
    expect(JSON.parse((await buffer(refused)).toString())).toMatchObject({
      error: "CursorTooOld"
    });
    // Answered, not left waiting on a connection that has gone.
    await expect.poll(() => terrarium.events.inFlight()).toEqual([]);
  }, 30_000);
});

/** A browser in a process of its own (`./fixtures/browser/connection.js`), with a connection through the proxy to `host`, asking for `path` there. */
const browserTo = (proxy: Proxy, host?: string, path?: string) => {
  const browser = spawn(
    process.execPath,
    [
      fileURLToPath(
        new URL("./fixtures/browser/connection.js", import.meta.url)
      ),
      proxy.url,
      proxy.ca,
      ...(host === undefined ? [] : [host]),
      ...(path === undefined ? [] : [path])
    ],
    { stdio: ["pipe", "pipe", "inherit"] }
  );
  const said: string[] = [];
  let heard = 0;

  createInterface({ input: browser.stdout }).on("line", (line) => {
    said.push(line);
  });

  /** What the browser says next, or `silent` when it's said nothing for two seconds. */
  const next = async (): Promise<string> => {
    for (let waited = 0; waited < 2000; waited += 20) {
      const line = said[heard];

      if (line !== undefined) {
        heard += 1;

        return line;
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- waiting for the browser to say something.
      await sleep(20);
    }

    return "silent";
  };

  /** Send a request, or with `garble` what isn't TLS. */
  const say = (line = ""): void => {
    browser.stdin.write(`${line}\n`);
  };

  return {
    next,
    say,
    /** Send a request, and hear what the browser says first. */
    ask: async (): Promise<string> => {
      say();

      return next();
    },
    close: () => browser.kill()
  };
};

/** An error left on this thread's OpenSSL, as Mock Service Worker's made-up session leaves one where Node leaks it, for the next TLS connection in the thread that reads to take as its own. */
const strayTlsError = (): void => {
  new TLSSocket(new Socket(), {
    session: Buffer.from("mocked session")
  }).destroy();
};

describe("a browser's connection the proxy decrypts", () => {
  let terrarium: Terrarium;

  beforeAll(async () => {
    terrarium = await createTerrarium();
  });

  // A made-up session leaves more than one error, and a connection takes one: what's left would fail whatever OpenSSL does next in the next test, such as reading a key. Making a secure context clears it.
  afterEach(() => {
    createSecureContext();
  });

  afterAll(async () => {
    await terrarium.dispose();
  });

  // Seen as an app's pages stopping partway through loading, every request after a point never reaching the app, in a sandbox inside a Vite dev server: the app's `fetch` goes through Mock Service Worker there, which makes up a TLS session for each connection it answers, and `fetch` offers that session back on its next connection to the same host. OpenSSL can't read it, and leaves its errors on this thread for the next connection that reads to take as its own: often a browser's. A connection that hears of a TLS error has to end, so the browser sends its request again on another, as it does when a connection it reused closes; left open, it answered once more and then never again, and the page waited on it until the test timed out.
  it("ends a connection whose TLS fails, rather than leaving the browser waiting on it for an answer", async ({
    skip
  }) => {
    const proxy = await startProxy(terrarium, {
      host: "127.0.0.1",
      port: 0,
      upgrade: () => undefined
    });
    const { next, ask, close } = browserTo(proxy);

    try {
      await expect(next()).resolves.toBe("ready");
      await expect(ask()).resolves.toBe("answered");

      strayTlsError();

      const outcomes: string[] = [];

      for (
        let request = 0;
        request < 3 && !outcomes.includes("closed");
        request++
      ) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one request after another on one connection, as a browser sends them.
        outcomes.push(await ask());
      }

      // Answered, or closed so the browser knows to ask again: never left open and silent.
      expect(outcomes).not.toContain("silent");
      // The error is made by a leak of Node's, which not every Node has: 24.23 on Linux and 26.13 on Windows leave it for the connection to take, 26.14 on Linux leaves nothing. Where nothing reached the connection the proxy had nothing to end, and this says so rather than passing for having shown it.
      skip(
        !outcomes.includes("closed"),
        "this Node left no OpenSSL error behind for the connection to take"
      );
    } finally {
      close();
      await proxy.close();
    }
  }, 15_000);

  // Seen as an OAuth callback reaching an app twice when two end-to-end test files ran side by side: the app answered the first and spent the sign-in's single-use state, then refused the second with "this browser did not start that sign-in". The error is taken by the read that brings the request in, after the request is already on its way to the app, so the connection ends with the app answering a request whose answer can't be delivered. A browser sends a request again when a connection it has had an answer on ends before any of the next one's answer has come: the app has to hear it once, not once for each time the browser sends it. The group host's proxy is the same proxy, refusing what the sandbox doesn't own.
  it.for<{ proxy: string; unowned: Unowned; host: string }>([
    { proxy: "a browser's", unowned: "network", host: "once.example.test" },
    { proxy: "the group host's", unowned: "refuse", host: "host.example.test" }
  ])(
    "never hands the app a request twice because the connection it came in on failed: $proxy proxy",
    { timeout: 15_000 },
    async ({ unowned, host }, { skip }) => {
      let handled = 0;

      // Answered once it has been to somewhere else and back, as a sign-in's callback answers once it has exchanged its code for tokens: by then the read that brought the request in is long done.
      terrarium.mount(host, async () => {
        handled += 1;
        await sleep(50);

        return new Response("signed in");
      });

      const proxy = await startProxy(terrarium, {
        host: "127.0.0.1",
        port: 0,
        upgrade: () => undefined,
        unowned
      });
      const { next, ask, close } = browserTo(proxy, host, "/callback");
      const { seq: since } = terrarium.events.mark("signing in");

      try {
        await expect(next()).resolves.toBe("ready");
        await expect(ask()).resolves.toBe("answered");

        strayTlsError();

        const outcomes = [await ask()];

        while (!["answered", "silent"].includes(outcomes.at(-1) ?? "")) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- what the browser says, one thing after another, until it has its answer.
          outcomes.push(await next());
        }

        // The browser had its answer, and the app heard each of its two requests once.
        expect(outcomes.at(-1)).toBe("answered");
        expect(handled).toBe(2);
        // As in the test above: where this Node left no error behind, nothing failed for the proxy to be safe from.
        skip(
          !outcomes.includes("resent"),
          "this Node left no OpenSSL error behind for the connection to take"
        );
        // And the log says what became of the request the failed connection brought in, without anyone having to look for it.
        await expect(
          terrarium.events.list({ since, failed: true })
        ).resolves.toEqual([
          expect.objectContaining({
            data: expect.objectContaining({
              method: "GET",
              url: `https://${host}/callback`,
              error: {
                name: "ConnectionFailed",
                message: expect.stringMatching(
                  /^The connection to the browser failed as the request came in, so it wasn't handed on, for the browser to send again \(.*ASN1.*\)\.$/u
                )
              }
            })
          })
        ]);
      } finally {
        close();
        await proxy.close();
      }
    }
  );

  // The app has the request and will answer it, but the connection the answer would go back on has failed: nothing about that is the app's to report, so the proxy says it, or an answer the log calls given simply never arrives.
  it("says in the log when a connection fails after its request was handed on, before the answer reached the browser", async () => {
    let handled = 0;

    terrarium.mount("slow-answer.example.test", async () => {
      handled += 1;
      await sleep(200);

      return new Response("too late");
    });

    const proxy = await startProxy(terrarium, {
      host: "127.0.0.1",
      port: 0,
      upgrade: () => undefined
    });
    const { next, say, close } = browserTo(
      proxy,
      "slow-answer.example.test",
      "/page"
    );
    const { seq: since } = terrarium.events.mark("answering slowly");

    try {
      await expect(next()).resolves.toBe("ready");
      // The request, then, while the app is still answering it, what fails the connection.
      say();
      await expect.poll(() => handled).toBe(1);
      say("garble");
      await expect(next()).resolves.toBe("closed");

      await expect
        .poll(async () => terrarium.events.list({ since, failed: true }))
        .toEqual([
          expect.objectContaining({
            from: "proxy",
            data: expect.objectContaining({
              method: "GET",
              url: "https://slow-answer.example.test/page",
              error: {
                name: "ConnectionFailed",
                message: expect.stringMatching(
                  /^The connection to the browser failed before the answer reached it, after the request was handed on \(.+\)\.$/u
                )
              }
            })
          })
        ]);
      expect(handled).toBe(1);
    } finally {
      close();
      await proxy.close();
    }
  }, 15_000);

  // A browser cancels a request it no longer wants, such as a search typed past, by resetting its connection: that's the browser going, as when it navigates away, and a failure in the log would bury the one that matters.
  it("records nothing when a browser resets its connection while its request is being answered", async () => {
    let answered = 0;

    terrarium.mount("typeahead.example.test", async () => {
      await sleep(200);
      answered += 1;

      return new Response("no longer wanted");
    });

    const proxy = await startProxy(terrarium, {
      host: "127.0.0.1",
      port: 0,
      upgrade: () => undefined
    });
    const { next, say, close } = browserTo(
      proxy,
      "typeahead.example.test",
      "/search"
    );
    const { seq: since } = terrarium.events.mark("typing past a search");

    try {
      await expect(next()).resolves.toBe("ready");
      say();
      await sleep(50);
      say("reset");
      await expect(next()).resolves.toBe("closed");
      await expect.poll(() => answered).toBe(1);

      await expect(
        terrarium.events.list({ since, failed: true })
      ).resolves.toEqual([]);
    } finally {
      close();
      await proxy.close();
    }
  }, 15_000);
});
