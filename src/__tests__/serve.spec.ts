import { connect, type Socket } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { serve, type Listening } from "../serve";
import { freePorts } from "./ports";

/**
 * The reference PDS, and any process `@saeris/terrarium/register` points at the sandbox, sends each request for the sandbox to its control API, over a connection it keeps open between requests. If the sandbox closes that connection while a request is already waiting in it, which it does when its process is busy just as the connection's idle time runs out, the request is lost: the operating system answers a socket closed with unread data by resetting the connection, and the PDS reports `UpstreamFailure` (`ECONNRESET`) for whatever it was doing, such as creating an account. On a loaded machine that happened in 2 of 5 runs of a suite creating accounts on the reference PDS.
 */

/** Stops this thread outright, as a busy sandbox's process does: nothing it serves is read until it's done. */
const busy = (milliseconds: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
};

/** The next whole response on a socket, or the error that ended it first. */
const answer = async (socket: Socket): Promise<string> =>
  new Promise((resolve, reject) => {
    let received = "";
    const onData = (chunk: Buffer): void => {
      received += chunk.toString("latin1");

      const [head = "", body = ""] = received.split("\r\n\r\n");
      const length = Number(
        /content-length: (?<bytes>\d+)/iu.exec(head)?.groups?.["bytes"] ?? 0
      );

      if (received.includes("\r\n\r\n") && body.length >= length) {
        socket.off("data", onData);
        socket.off("error", reject);
        resolve(head.split("\r\n")[0] ?? "");
      }
    };

    socket.on("data", onData);
    socket.once("error", reject);
  });

describe("a connection the sandbox has answered on", () => {
  let sandbox: Listening;
  let port: number;

  beforeAll(async () => {
    port = await freePorts();
    sandbox = await serve(async () => new Response("answered"), {
      host: "127.0.0.1",
      port
    });
  });

  afterAll(async () => {
    await sandbox.close();
  });

  it("still answers a request sent on it while the sandbox was busy past Node's keep-alive timeout", async () => {
    const socket = connect(port, "127.0.0.1");

    try {
      socket.write("GET /health HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n");
      await expect(answer(socket)).resolves.toBe("HTTP/1.1 200 OK");

      const second = answer(socket);

      // A PLC operation, as the reference PDS posts when it creates an account: a request that can't simply be sent again.
      socket.write(
        "POST /_proxy HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n{}"
      );
      // Longer than a Node server leaves a connection idle by default (the 5 seconds it tells clients, and 1 more to spare), with the request already waiting in it.
      busy(6500);

      await expect(second).resolves.toBe("HTTP/1.1 200 OK");
    } finally {
      socket.destroy();
    }
  }, 15_000);
});
