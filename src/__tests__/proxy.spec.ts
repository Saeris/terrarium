import { spawn } from "node:child_process";
import { connect, createServer, Socket, type Server } from "node:net";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { connect as tlsConnect, TLSSocket } from "node:tls";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { startProxy, type Proxy } from "../proxy";
import { createTerrarium, type Terrarium } from "../terrarium";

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
    const proxy = await startProxy(terrarium, {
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
      await proxy.close();
    }
  });

  // The group host's client keeps a connection through the proxy open between requests, as any HTTP client does. If the proxy closes it while a request is already waiting in it, which a Node server does when its process is busy just as the connection's idle time runs out, the request is lost: the host saw `error sending request` for a PLC lookup, after waiting out its own 10-second timeout.
  it("still answers a request sent on a connection it decrypts while the sandbox was busy past Node's keep-alive timeout", async () => {
    const proxy = await startProxy(terrarium, {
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
      await proxy.close();
    }
  }, 15_000);
});

describe("a browser's connection the proxy decrypts", () => {
  let terrarium: Terrarium;

  beforeAll(async () => {
    terrarium = await createTerrarium();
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
    const browser = spawn(
      process.execPath,
      [
        fileURLToPath(
          new URL("./fixtures/browser/connection.js", import.meta.url)
        ),
        proxy.url,
        proxy.ca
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
    const ask = async (): Promise<string> => {
      browser.stdin.write("\n");

      return next();
    };

    try {
      await expect(next()).resolves.toBe("ready");
      await expect(ask()).resolves.toBe("answered");

      // An error left on this thread's OpenSSL, as Mock Service Worker's made-up session leaves one.
      new TLSSocket(new Socket(), {
        session: Buffer.from("mocked session")
      }).destroy();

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
      browser.kill();
      await proxy.close();
    }
  }, 15_000);
});
