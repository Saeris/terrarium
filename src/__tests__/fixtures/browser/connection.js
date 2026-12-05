// A browser's connection through the proxy, decrypted at a host the sandbox answers (plc.directory unless it's given another, and a path there), in a process of its own as a browser is: its OpenSSL keeps errors apart from the sandbox's. It sends a request for each line on its input, and says `ready` once the connection is up, `answered` for each answer, and `closed` when the connection ends. A line saying `garble` sends bytes that aren't TLS on the connection instead, which the proxy can't decrypt, and one saying `reset` resets it. As Chromium does, a request on a connection that has already brought an answer, which ends before any of this one's answer arrives, is sent again on a new connection, and it says `resent`.
import { connect } from "node:net";
import process from "node:process";
import { createInterface } from "node:readline";
import { connect as tlsConnect } from "node:tls";
import { URL } from "node:url";

const [proxy = "", ca = "", host = "plc.directory", path = "/_health"] =
  process.argv.slice(2);
const { hostname, port } = new URL(proxy);
/** Send the request on the connection open now. */
let send = () => undefined;
/** Send what isn't TLS on the connection open now. */
let garble = () => undefined;
/** Reset the connection open now, as a browser that gives up on a request does. */
let reset = () => undefined;

const open = (resending) => {
  const raw = connect({ host: hostname, port: Number(port) });

  raw.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`);
  raw.once("data", () => {
    const decrypted = tlsConnect({ socket: raw, servername: host, ca });
    let received = "";
    let answers = 0;
    let waiting = false;

    send = () => {
      waiting = true;
      decrypted.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
    };
    garble = () => {
      raw.write("not TLS\r\n");
    };
    reset = () => {
      raw.resetAndDestroy();
    };
    decrypted.on("error", () => undefined);
    decrypted.on("data", (chunk) => {
      received += chunk.toString("latin1");

      const [head = "", body = ""] = received.split("\r\n\r\n");
      const length = Number(
        /content-length: (?<length>\d+)/iu.exec(head)?.groups?.length ?? 0
      );

      if (received.includes("\r\n\r\n") && body.length >= length) {
        process.stdout.write("answered\n");
        received = "";
        answers += 1;
        waiting = false;
      }
    });
    decrypted.on("close", () => {
      process.stdout.write("closed\n");

      if (waiting && answers > 0 && received === "") {
        process.stdout.write("resent\n");
        open(true);
      }
    });
    decrypted.once("secureConnect", () => {
      if (resending) {
        send();
      } else {
        process.stdout.write("ready\n");
      }
    });
  });
};

open(false);
createInterface({ input: process.stdin }).on("line", (line) => {
  if (line === "garble") {
    garble();
  } else if (line === "reset") {
    reset();
  } else {
    send();
  }
});
