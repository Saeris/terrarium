import { spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { startServer, type Server } from "../server";
import type { Account } from "../terrarium";
import { sandboxPorts } from "./ports";
import { PROCESS_HOOK_MS } from "./hooks";

/**
 * An app's dev server is its own process, out of reach of anything a test sets up in its own. Preloaded with `@saeris/terrarium/register`, that process reaches a running sandbox at the network's own addresses, as code under Mock Service Worker does, without one line of its configuration changing.
 */

const REGISTER = fileURLToPath(
  new URL("../../dist/register.mjs", import.meta.url)
);
const NOTE = "dev.terrarium.test.note";

/** An app that knows nothing about Terrarium: it reads an account, then follows it on Jetstream, and says what it found. */
const APP = `
const did = process.argv[2];
const document = await (await fetch("https://plc.directory/" + did)).json();
const pds = document.service[0].serviceEndpoint;
const record = await (await fetch(pds + "/xrpc/com.atproto.repo.getRecord?repo=" + did + "&collection=${NOTE}&rkey=hello")).json();
console.log(JSON.stringify({ pds, text: record.value.text }));
const socket = new WebSocket("wss://jetstream2.us-east.bsky.network/subscribe?wantedDids=" + did);
socket.addEventListener("open", () => console.log(JSON.stringify({ listening: true })));
socket.addEventListener("message", (event) => {
  const message = JSON.parse(String(event.data));
  if (message.commit?.record?.text === "heard by the app") {
    console.log(JSON.stringify({ heard: message.commit.record.text }));
    process.exit(0);
  }
});
`;

/** An app following Jetstream with the `ws` package, whose path it's given, as `@atproto/ws-client` does in Node, and so Contrail and `@bsky/jetstream`. */
const WS_APP = `
import { createRequire } from "node:module";
const WebSocket = createRequire(import.meta.url)(process.argv[3]);
const socket = new WebSocket("wss://jetstream2.us-east.bsky.network/subscribe?wantedDids=" + process.argv[2]);
socket.on("open", () => console.log(JSON.stringify({ listening: true })));
socket.on("error", (error) => {
  console.log(JSON.stringify({ error: error.message }));
  process.exit(1);
});
socket.on("message", (data) => {
  const message = JSON.parse(String(data));
  if (message.commit?.record?.text === "heard through ws") {
    console.log(JSON.stringify({ heard: message.commit.record.text }));
    process.exit(0);
  }
});
`;

/** An app reaching for the internet, and for this machine, to see which get through. */
const ELSEWHERE = `
const http = await fetch("https://example.com/").then((response) => response.status);
const local = await fetch(process.env.TERRARIUM_URL + "/health").then((response) => response.status);
const socket = await new Promise((resolve) => {
  const connection = new WebSocket("wss://example.com/");
  connection.addEventListener("open", () => resolve("open"));
  connection.addEventListener("error", () => resolve("error"));
});
const held = await fetch("https://example.com/.well-known/atproto-did").then((response) => response.text());
const unheld = await fetch("https://example.org/.well-known/atproto-did").then((response) => response.status);
console.log(JSON.stringify({ http, local, socket, held, unheld }));
`;

/** A test runner's setup file, asking for what the preload wasn't asked for: the built package's `intercept`, as a project imports it. */
const REFUSING = `
import { intercept } from ${JSON.stringify(new URL("../../dist/intercept.mjs", import.meta.url).href)};
await intercept({ control: process.env.TERRARIUM_URL, unowned: "refuse" });
console.log(await fetch("http://nobody.invalid/").then((response) => response.status, () => "let out"));
`;

/** An app looking handles up through Node's own DNS, as `@atproto/identity` does before it tries HTTPS, at the DNS server `DNS_SERVER` names. */
const DNS = `
import dns from "node:dns";
dns.setServers([process.env.DNS_SERVER]);
const txt = (name) => dns.promises.resolveTxt(name).then((records) => records, (error) => error.code);
const callback = (name) => new Promise((resolve) => dns.resolveTxt(name, (error, records) => resolve(error ? error.code : records)));
console.log(JSON.stringify({
  held: await txt("_atproto.example.com"),
  sandbox: await callback("_atproto.alice.test"),
  nobody: await txt("_atproto.nobody.test"),
  unheld: await txt("_atproto.example.org"),
  published: await txt("_lexicon.test.terrarium.dev"),
  other: await txt("_lexicon.example.org")
}));
`;

/** An app reading the reference PDS's OAuth metadata, as an OAuth client does before it signs anyone in there: long enough for the PDS to compress it for a client that accepts that, as Node's `fetch` does. */
const METADATA = `
const response = await fetch(process.argv[2] + "/.well-known/oauth-authorization-server");
console.log(JSON.stringify({ issuer: (await response.json()).issuer }));
`;

/** A DNS server that answers every query with "no such name", and remembers the names it was asked, so a test can see what reached a real resolver. */
const dnsServer = async (): Promise<{
  address: string;
  heard: string[];
  close(): void;
}> => {
  const heard: string[] = [];
  const socket = createSocket("udp4");

  socket.on("message", (query, from) => {
    const labels: string[] = [];

    // The question's name, as length-prefixed labels after the 12-byte header.
    for (let at = 12; (query[at] ?? 0) > 0; at += (query[at] ?? 0) + 1) {
      labels.push(
        query.subarray(at + 1, at + 1 + (query[at] ?? 0)).toString("ascii")
      );
    }

    heard.push(labels.join("."));

    const answer = Buffer.from(query);

    // A response, recursion available, NXDOMAIN, with nothing in it.
    answer.writeUInt16BE(0x81_83, 2);
    answer.fill(0, 6, 12);
    socket.send(answer, from.port, from.address);
  });
  await new Promise<void>((resolve) => {
    socket.bind(0, "127.0.0.1", resolve);
  });

  return {
    address: `127.0.0.1:${String(socket.address().port)}`,
    heard,
    close() {
      socket.close();
    }
  };
};

const run = async (
  script: string,
  args: string[],
  env: Record<string, string>
): Promise<{ stdout: string; stderr: string }> =>
  new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--import", pathToFileURL(REGISTER).href, script, ...args],
      { env: { ...process.env, ...env } }
    );
    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", () => {
      resolve({ stdout, stderr });
    });
  });

describe("terrarium in another process", () => {
  let server: Server;
  let alice: Account;
  let site: Account;
  let dir: string;

  beforeAll(async () => {
    if (!existsSync(REGISTER)) {
      throw new Error(
        `${REGISTER} is missing: build with \`vp pack\` before testing the preload.`
      );
    }

    dir = await mkdtemp(join(tmpdir(), "terrarium-register-"));
    server = await startServer(await sandboxPorts());
    alice = await server.terrarium.createAccount({ name: "alice" });
    site = await server.terrarium.createAccount({
      name: "site",
      handle: "example.com"
    });
    await server.terrarium.seed("alice", [
      { collection: NOTE, rkey: "hello", record: { text: "hello, process" } }
    ]);
    // The reference PDS looks a space type's lexicon up only through Node's own DNS.
    await server.terrarium.publishLexicons("alice", [
      {
        lexicon: 1,
        id: "dev.terrarium.test.room",
        defs: { main: { type: "space", key: "any", collections: [NOTE] } }
      }
    ]);
    await writeFile(join(dir, "app.mjs"), APP);
    await writeFile(join(dir, "ws.mjs"), WS_APP);
    await writeFile(join(dir, "elsewhere.mjs"), ELSEWHERE);
    await writeFile(join(dir, "refusing.mjs"), REFUSING);
    await writeFile(join(dir, "dns.mjs"), DNS);
    await writeFile(join(dir, "metadata.mjs"), METADATA);
  }, PROCESS_HOOK_MS);

  afterAll(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }, PROCESS_HOOK_MS);

  it("reads the sandbox and follows its Jetstream from an unmodified app", async () => {
    const child = spawn(
      process.execPath,
      [
        "--import",
        pathToFileURL(REGISTER).href,
        join(dir, "app.mjs"),
        alice.did
      ],
      { env: { ...process.env, TERRARIUM_URL: server.url } }
    );
    const lines = createInterface({ input: child.stdout });
    const said: unknown[] = [];
    let stderr = "";

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    for await (const line of lines) {
      const message = JSON.parse(line) as Record<string, unknown>;

      said.push(message);

      if (message["listening"] === true) {
        await server.terrarium.seed("alice", [
          { collection: NOTE, record: { text: "heard by the app" } }
        ]);
      }
    }

    expect(stderr).toBe("");
    expect(said).toEqual([
      { pds: "https://alice.terrarium.test", text: "hello, process" },
      { listening: true },
      { heard: "heard by the app" }
    ]);
  }, 60_000);

  // `ws` opens a socket with an HTTP upgrade request, which the interception could only answer as a request: Jetstream's address gave it a 502, so an indexer reading Jetstream through it never heard a thing.
  it("carries a WebSocket the ws package opens to Jetstream", async () => {
    const child = spawn(
      process.execPath,
      [
        "--import",
        pathToFileURL(REGISTER).href,
        join(dir, "ws.mjs"),
        alice.did,
        createRequire(import.meta.url).resolve("ws")
      ],
      { env: { ...process.env, TERRARIUM_URL: server.url } }
    );
    const said: unknown[] = [];
    let stderr = "";

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    for await (const line of createInterface({ input: child.stdout })) {
      const message = JSON.parse(line) as Record<string, unknown>;

      said.push(message);

      if (message["listening"] === true) {
        await server.terrarium.seed("alice", [
          { collection: NOTE, record: { text: "heard through ws" } }
        ]);
      }
    }

    expect({ said, stderr }).toEqual({
      said: [{ listening: true }, { heard: "heard through ws" }],
      stderr: ""
    });
  }, 60_000);

  // An OAuth client in the dev server fails here first, as "Failed to resolve OAuth server metadata", and no account on the reference PDS can sign in.
  it("reads what the reference PDS answers, compressed or not", async () => {
    const bob = await server.terrarium.createAccount({
      name: "bob",
      engine: "reference"
    });
    const { stdout, stderr } = await run(
      join(dir, "metadata.mjs"),
      [bob.endpoint],
      { TERRARIUM_URL: server.url }
    );

    expect({ stdout: stdout.trim(), stderr }).toEqual({
      stdout: JSON.stringify({ issuer: bob.endpoint }),
      stderr: ""
    });
  }, 60_000);

  it("keeps the process off the internet when asked, saying what it refused, but not off this machine", async () => {
    const { stdout, stderr } = await run(join(dir, "elsewhere.mjs"), [], {
      TERRARIUM_URL: server.url,
      TERRARIUM_UNOWNED: "refuse"
    });

    // example.com is held by a sandbox account as its handle, so its handle lookup is answered even though the rest of the domain is refused; example.org's isn't anyone's.
    expect(JSON.parse(stdout)).toEqual({
      http: 502,
      local: 200,
      socket: "error",
      held: site.did,
      unheld: 502
    });
    expect(stderr).toContain(
      "Terrarium refused a request to https://example.com"
    );
    expect(stderr).toContain(
      "Terrarium refused a request to wss://example.com"
    );
    expect(stderr).toContain(
      "Terrarium refused a request to https://example.org"
    );
  }, 60_000);

  // `terrarium run "vp test"` preloads the test runner without refusing anything, and the suite's setup file is what knows it mustn't leave the sandbox.
  it("keeps the process off the internet when something in it asks, though the preload didn't", async () => {
    const { stdout } = await run(join(dir, "refusing.mjs"), [], {
      TERRARIUM_URL: server.url,
      TERRARIUM_UNOWNED: "network"
    });

    expect(stdout.trim()).toBe("502");
  }, 60_000);

  // A resolver that asks DNS first takes a real domain's own `_atproto` record over the sandbox's answer by HTTPS, so a sandbox account at that domain would resolve to the real account's DID. And every lookup would leave the machine.
  it("answers the sandbox's handles over Node's own DNS, and sends nothing else of the sandbox's to a real resolver", async () => {
    const resolver = await dnsServer();

    try {
      const { stdout, stderr } = await run(join(dir, "dns.mjs"), [], {
        TERRARIUM_URL: server.url,
        DNS_SERVER: resolver.address
      });

      expect(stderr).toBe("");
      expect(JSON.parse(stdout)).toEqual({
        held: [[`did=${site.did}`]],
        sandbox: [[`did=${alice.did}`]],
        // A .test handle nobody holds can't be anywhere else.
        nobody: "ENOTFOUND",
        // What the sandbox doesn't hold goes where it always did.
        unheld: "ENOTFOUND",
        published: [[`did=${alice.did}`]],
        other: "ENOTFOUND"
      });
      expect(resolver.heard).toEqual([
        "_atproto.example.org",
        "_lexicon.example.org"
      ]);
    } finally {
      resolver.close();
    }
  }, 60_000);

  it("refuses every other TXT lookup when keeping the process off the network, saying what it refused", async () => {
    const resolver = await dnsServer();

    try {
      const { stdout, stderr } = await run(join(dir, "dns.mjs"), [], {
        TERRARIUM_URL: server.url,
        TERRARIUM_UNOWNED: "refuse",
        DNS_SERVER: resolver.address
      });

      expect(JSON.parse(stdout)).toEqual({
        held: [[`did=${site.did}`]],
        sandbox: [[`did=${alice.did}`]],
        nobody: "ENOTFOUND",
        unheld: "EREFUSED",
        published: [[`did=${alice.did}`]],
        other: "EREFUSED"
      });
      expect(resolver.heard).toEqual([]);
      expect(stderr).toContain(
        "Terrarium refused a DNS lookup of _lexicon.example.org"
      );
    } finally {
      resolver.close();
    }
  }, 60_000);
});
