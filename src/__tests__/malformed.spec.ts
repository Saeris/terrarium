import { once } from "node:events";
import {
  connect,
  createServer,
  type AddressInfo,
  type Server as TcpServer,
  type Socket
} from "node:net";
import { connect as tlsConnect } from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { startServer, type Server } from "../server";
import { sandboxPorts, type SandboxPorts } from "./ports";

/**
 * Every account, group and app under test shares one sandbox, so whatever one client gets wrong is that client's alone to hear about. A request the sandbox can't make sense of, thrown over where nothing catches it, ended the whole process instead, and every test after it failed for no reason of its own.
 */

/** Everything a server says on `socket` until it hangs up, or until `enough` has been said. */
const said = async (socket: Socket, enough?: RegExp): Promise<string> =>
  new Promise((resolve) => {
    let received = "";

    socket.on("data", (chunk: Buffer) => {
      received += chunk.toString("latin1");

      if (enough?.test(received) === true) {
        resolve(received);
      }
    });
    // A reset is a server hanging up too.
    socket.on("error", () => undefined);
    socket.once("close", () => {
      resolve(received);
    });
  });

/** What a server says to `bytes`, sent as they are, which no HTTP client would. */
const send = async (port: number, bytes: string): Promise<string> => {
  const socket = connect(port, "127.0.0.1");
  const answer = said(socket, /\r\n\r\n/u);

  socket.write(bytes);

  try {
    return await answer;
  } finally {
    socket.destroy();
  }
};

const UPGRADE =
  "host: 127.0.0.1\r\nconnection: Upgrade\r\nupgrade: websocket\r\nsec-websocket-version: 13\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n";

/** A client's frame with a reserved bit set that no extension gives a meaning, which a server has to fail the connection for. */
const INVALID_FRAME = Buffer.from([0xf1, 0x80, 0, 0, 0, 0]);

describe("a sandbox sent something malformed", () => {
  let server: Server;
  let port: number;
  let ports: SandboxPorts["ports"];
  /** An app put inside the sandbox, which answers with whatever the test gives it, and the bytes it was asked with. */
  let app: TcpServer;
  let answer: (socket: Socket) => void;
  let asked = "";
  /** What nothing caught, any of which ends a sandbox in a process of its own. Vitest catches it here, so the sandbox carries on whether or not it would have. */
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown): void => {
    uncaught.push(error);
  };

  /** Something said inside a tunnel through the proxy to `target`, decrypted by it as a browser's requests are. */
  const inTunnel = async (target: string, bytes: string): Promise<string> => {
    const socket = connect(ports.proxy, "127.0.0.1");

    socket.write(`CONNECT ${target} HTTP/1.1\r\nhost: ${target}\r\n\r\n`);
    await once(socket, "data");

    const tls = tlsConnect({
      socket,
      ca: server.proxy.ca,
      host: "team.internal"
    });
    const heard = said(tls, /\r\n\r\n/u);

    tls.write(bytes);

    try {
      return await heard;
    } finally {
      tls.destroy();
    }
  };
  /** What the sandbox answers for the app at `path`, asked as a preloaded process asks. */
  const throughSandbox = async (path: string): Promise<Response> =>
    fetch(`${server.url}/_proxy`, {
      headers: { "x-terrarium-url": `https://team.internal${path}` }
    });

  const stillAnswers = async (): Promise<void> => {
    expect(uncaught.splice(0)).toEqual([]);
    expect((await fetch(`${server.url}/health`)).status).toBe(200);
    expect((await fetch(`${server.plcUrl}/_health`)).status).toBe(200);
    expect((await fetch(`${server.proxy.url}/ca.pem`)).status).toBe(200);
    expect(
      (await fetch(`http://127.0.0.1:${String(ports.jetstream)}/subscribe`))
        .status
    ).toBe(426);
  };

  beforeAll(async () => {
    process.on("uncaughtExceptionMonitor", onUncaught);
    process.on("unhandledRejection", onUncaught);

    const chosen = await sandboxPorts();

    ({ port, ports } = chosen);
    server = await startServer(chosen);
    app = createServer((socket) => {
      socket.on("error", () => undefined);
      socket.once("data", (chunk) => {
        asked = chunk.toString("latin1");
        answer(socket);
      });
    });
    app.listen(0, "127.0.0.1");
    await once(app, "listening");
    await server.apps.add({
      host: "team.internal",
      url: `http://127.0.0.1:${String((app.address() as AddressInfo).port)}`
    });
  }, 60_000);

  afterAll(async () => {
    await server.close();
    app.close();
    process.off("uncaughtExceptionMonitor", onUncaught);
    process.off("unhandledRejection", onUncaught);
  });

  it.each([
    ["a method no Request can have", "TRACE /health HTTP/1.1"],
    ["a target in the form a proxy is sent", "GET http://127.0.0.1/ HTTP/1.1"],
    ["a target that isn't an address", "OPTIONS * HTTP/1.1"]
  ])("refuses %s, and carries on", async (_, line) => {
    for (const each of [port, ports.plc, ports.jetstream]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one after another, so a failure says which port.
      await expect(
        send(each, `${line}\r\nhost: 127.0.0.1\r\n\r\n`)
      ).resolves.toMatch(/^HTTP\/1\.1 400 /u);
    }

    await stillAnswers();
  });

  // A test runner killed as it creates an account, say.
  it("carries on when a client goes before it has sent the whole of its body", async () => {
    const socket = connect(port, "127.0.0.1");

    await once(socket, "connect");
    await new Promise((resolve) => {
      socket.write(
        "POST /accounts HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n{",
        resolve
      );
    });
    // The sandbox has the request by the time it has answered one that came after it.
    expect((await fetch(`${server.url}/health`)).status).toBe(200);
    socket.destroy();
    await once(socket, "close");

    await stillAnswers();
  });

  it("refuses a WebSocket to Jetstream at a target that isn't an address, and carries on", async () => {
    await expect(
      send(ports.jetstream, `GET //[ HTTP/1.1\r\n${UPGRADE}`)
    ).resolves.toMatch(/^HTTP\/1\.1 400 /u);

    await stillAnswers();
  });

  it("closes a WebSocket that sends an invalid frame, and carries on", async () => {
    const socket = connect(ports.jetstream, "127.0.0.1");
    const opened = said(socket, /\r\n\r\n/u);

    socket.write(`GET /subscribe HTTP/1.1\r\n${UPGRADE}`);
    await expect(opened).resolves.toMatch(/^HTTP\/1\.1 101 /u);

    const closed = said(socket);

    socket.write(INVALID_FRAME);
    await closed;

    await stillAnswers();
  });

  it("closes a WebSocket through the proxy that sends an invalid frame, and carries on", async () => {
    const socket = connect(ports.proxy, "127.0.0.1");
    const host = "jetstream2.us-east.bsky.network";

    socket.write(`CONNECT ${host}:443 HTTP/1.1\r\nhost: ${host}\r\n\r\n`);
    await once(socket, "data");

    const tls = tlsConnect({ socket, ca: server.proxy.ca, host });
    const opened = said(tls, /\r\n\r\n/u);

    tls.write(`GET /subscribe HTTP/1.1\r\n${UPGRADE}`);
    await expect(opened).resolves.toMatch(/^HTTP\/1\.1 101 /u);

    const closed = said(tls);

    tls.write(INVALID_FRAME);
    await closed;

    await stillAnswers();
  });

  it("refuses a tunnel to something that isn't a host and port, and carries on", async () => {
    await expect(
      send(ports.proxy, "CONNECT a:b:c HTTP/1.1\r\nhost: a\r\n\r\n")
    ).resolves.toMatch(/^HTTP\/1\.1 400 /u);

    await stillAnswers();
  });

  it("refuses a WebSocket inside a tunnel at a target that isn't a path, and carries on", async () => {
    await expect(
      inTunnel("team.internal:8443", `GET http://x/ HTTP/1.1\r\n${UPGRADE}`)
    ).resolves.toMatch(/^HTTP\/1\.1 400 /u);

    await stillAnswers();
  });

  // Resolved against the app's address, rather than joined to it, a path of two slashes is another address: one that can't be read ended the sandbox, and one that can sent the app's request to somebody else.
  it("asks an app for a path that starts with two slashes, as a path", async () => {
    answer = (socket) => {
      socket.end("HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n");
    };

    await expect(
      inTunnel("team.internal:443", `GET //[ HTTP/1.1\r\n${UPGRADE}`)
    ).resolves.toMatch(/^HTTP\/1\.1 404 /u);
    expect(asked).toMatch(/^GET \/\/\[ HTTP/u);

    expect((await throughSandbox("//elsewhere.test/x")).status).toBe(404);
    expect(asked).toMatch(/^GET \/\/elsewhere\.test\/x HTTP/u);

    await stillAnswers();
  });

  // An app under development answers with whatever its bugs make it.
  it.each([
    ["a status no Response can have", "HTTP/1.1 999 No\r\n\r\n", 502],
    ["a status that has no body", "HTTP/1.1 205 Reset Content\r\n\r\n", 205]
  ])("carries on when an app answers with %s", async (_, bytes, status) => {
    answer = (socket) => {
      socket.end(bytes);
    };

    expect((await throughSandbox("/")).status).toBe(status);

    await stillAnswers();
  });

  it("carries on when an app hangs up halfway through its answer", async () => {
    answer = (socket) => {
      socket.end("HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\nhalf");
    };

    // The answer never came, and it's not made out to have.
    await expect(throughSandbox("/")).rejects.toThrow("fetch failed");

    await stillAnswers();
  });
});
