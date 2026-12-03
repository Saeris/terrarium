// A browser's one connection through the proxy, decrypted at plc.directory, in a process of its own as a browser is: its OpenSSL keeps errors apart from the sandbox's. It sends a request for each line on its input, and says `ready` once the connection is up, `answered` for each answer, and `closed` when the connection ends.
import { connect } from "node:net";
import process from "node:process";
import { createInterface } from "node:readline";
import { connect as tlsConnect } from "node:tls";
import { URL } from "node:url";

const [proxy = "", ca = ""] = process.argv.slice(2);
const { hostname, port } = new URL(proxy);
const raw = connect({ host: hostname, port: Number(port) });

raw.write(
  "CONNECT plc.directory:443 HTTP/1.1\r\nHost: plc.directory:443\r\n\r\n"
);
raw.once("data", () => {
  const decrypted = tlsConnect({
    socket: raw,
    servername: "plc.directory",
    ca
  });
  let received = "";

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
    }
  });
  decrypted.on("close", () => {
    process.stdout.write("closed\n");
  });
  decrypted.once("secureConnect", () => {
    process.stdout.write("ready\n");
  });
  createInterface({ input: process.stdin }).on("line", () => {
    decrypted.write("GET /_health HTTP/1.1\r\nHost: plc.directory\r\n\r\n");
  });
});
