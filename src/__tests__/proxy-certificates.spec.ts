import { X509Certificate } from "node:crypto";
import { connect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { describe, expect, it, vi } from "vite-plus/test";
import { startProxy, type Proxy } from "../proxy";
import { createTerrarium } from "../terrarium";

/**
 * Every certificate the proxy makes has a random serial number, and one in 65,536 of them began with two zero bytes, which OpenSSL refuses as an integer not in its shortest form (`illegal padding`). The proxy then threw as it made the TLS server for that host, so a browser's connection, and a test run in CI, failed once in a long while for no reason anyone could see. The dice are loaded here to roll that serial every time.
 */
vi.mock(import("node:crypto"), async (original) => {
  const real = await original();

  return {
    ...real,
    randomBytes: (size: number) => Buffer.alloc(size)
  };
});

/** A browser's connection to the proxy, with a tunnel to `target` opened on it. */
const tunnel = async (proxy: Proxy, target: string): Promise<Socket> => {
  const { hostname, port } = new URL(proxy.url);
  const socket = connect({ host: hostname, port: Number(port) });

  socket.on("error", () => undefined);
  socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
  await new Promise((resolve) => {
    socket.once("data", resolve);
  });

  return socket;
};

describe("the proxy's certificates", () => {
  it("are ones OpenSSL takes even when the random serial number begins with zero bytes", async () => {
    await using terrarium = await createTerrarium();
    await using proxy = await startProxy(terrarium, {
      host: "127.0.0.1",
      port: 0,
      upgrade: () => undefined
    });

    // The authority's own, which a person installs and `terrarium browser` trusts by its key.
    expect(new X509Certificate(proxy.ca).serialNumber).not.toMatch(/^00/u);

    // And a host's, made when a browser first asks for it: the handshake completes only if the proxy could make a TLS server with it.
    const socket = tlsConnect({
      socket: await tunnel(proxy, "plc.directory:443"),
      servername: "plc.directory",
      ca: proxy.ca
    });
    const peer = await new Promise<string>((resolve, reject) => {
      socket.once("secureConnect", () => {
        resolve(socket.getPeerCertificate().serialNumber);
      });
      socket.once("error", reject);
    });

    socket.destroy();
    expect(peer).not.toMatch(/^00/u);
  });
});
