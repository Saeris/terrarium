import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { startServer, type Server } from "../server";
import type { Account } from "../terrarium";
import { freePorts, sandboxPorts } from "./ports";
import { PROCESS_HOOK_MS } from "./hooks";

/**
 * `terrarium mcp` is how a coding agent finds out why something failed in the sandbox, and drives it, without writing code or reading logs. What matters is what a model sees: tools it can tell apart and allow by their annotations, answers short enough to read whole, a refusal findable from a summary and explained by one event in full, a plain way forward when no sandbox is running, and never a secret, since tool output lands in transcripts. So every test here talks to the built CLI over stdio, as an agent's client launches it, against a real sandbox.
 */

const CLI = fileURLToPath(new URL("../../dist/cli.mjs", import.meta.url));

/** A JWT signed with something recognisable, so a test can tell whether the token itself reached a tool's output. */
const SIGNATURE = "c2lnbmF0dXJlLXRoYXQtbXVzdC1uZXZlci1iZS1zaG93bg";
const JWT = [
  { alg: "ES256", typ: "JWT" },
  { iss: "did:plc:nobody", aud: "x" }
]
  .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
  .concat(SIGNATURE)
  .join(".");
const PASSWORD = "carols-own-password";

const READ_TOOLS = [
  "events_summary",
  "events",
  "event",
  "status",
  "accounts",
  "groups"
];
const ACTING_TOOLS = [
  "mark",
  "create_account",
  "start_reference_pds",
  "seed_records",
  "create_group",
  "group_member",
  "seed_group_records",
  "jetstream"
];

interface Answer {
  readonly text: string;
  readonly isError: boolean;
}

const connect = async (url: string): Promise<Client> => {
  const client = new Client({ name: "terrarium-test", version: "0.0.0" });

  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [CLI, "mcp", "--url", url]
    })
  );

  return client;
};

const answer = async (
  client: Client,
  name: string,
  args: Record<string, unknown> = {}
): Promise<Answer> => {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n");

  return { text, isError: result.isError === true };
};

describe("terrarium mcp", () => {
  let dir: string;
  let server: Server;
  let client: Client;
  let bob: Account;
  /** Every tool's output but a deliberate ask for passwords: none may carry a secret. */
  const outputs: string[] = [];

  const call = async (
    name: string,
    args: Record<string, unknown> = {}
  ): Promise<Answer> => {
    const said = await answer(client, name, args);

    outputs.push(said.text);

    return said;
  };

  beforeAll(async () => {
    if (!existsSync(CLI)) {
      throw new Error(`${CLI} is missing: build with \`vp pack\` first.`);
    }

    dir = await mkdtemp(join(tmpdir(), "terrarium-mcp-"));
    server = await startServer({ dir, ...(await sandboxPorts()) });
    await server.terrarium.createAccount({ name: "alice" });
    bob = await server.terrarium.createAccount({ name: "bob" });
    client = await connect(server.url);
  }, PROCESS_HOOK_MS);

  afterAll(async () => {
    await client?.close();
    await server?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }, PROCESS_HOOK_MS);

  // A client allows read-only tools without asking, so exactly the tools that change nothing may say so, and the one that can replace records must say it's destructive.
  it("lists its tools, reads first, each described and annotated for what it does", async () => {
    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name)).toEqual([
      ...READ_TOOLS,
      ...ACTING_TOOLS
    ]);

    for (const tool of tools) {
      expect(tool.description?.length).toBeGreaterThan(40);
      expect(tool.annotations?.readOnlyHint).toBe(
        READ_TOOLS.includes(tool.name)
      );
      expect(tool.annotations?.openWorldHint).toBe(false);
    }

    expect(
      tools.find((tool) => tool.name === "seed_records")?.annotations
        ?.destructiveHint
    ).toBe(true);
    // The typical first call is spelled out where the model choosing a tool reads it.
    expect(
      tools.find((tool) => tool.name === "events_summary")?.description
    ).toContain('{ "since": "<the mark you dropped>" }');
  });

  // The flow it's for: mark, something fails between two services, the summary since the mark names the failure, and that one event in full shows what the refusing service said, its token redacted.
  it("finds a refusal between two services from a summary since a mark, and shows its body in one event", async () => {
    const marked = await call("mark", { label: "bob writes a note" });

    expect(marked.isError).toBe(false);

    const refused = await server.terrarium.fetch(
      new Request(`${bob.endpoint}/xrpc/com.atproto.repo.createRecord`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${JWT}`,
          "content-type": "application/json"
        },
        body: JSON.stringify({
          repo: bob.did,
          collection: "com.example.note",
          record: { text: "hi" }
        })
      }),
      { from: "pds:alice" }
    );

    expect(refused.status).toBeGreaterThanOrEqual(400);

    const summary = await call("events_summary", {
      since: "bob writes a note"
    });
    const line = summary.text
      .split("\n")
      .find((each) => each.includes("pds:alice→pds:bob"));

    expect(summary.text).toContain("failures: 1");
    expect(line).toMatch(
      new RegExp(
        `^#\\d+ \\S+ ! request pds:alice→pds:bob POST bob\\.terrarium\\.test/xrpc/com\\.atproto\\.repo\\.createRecord ${String(refused.status)} `,
        "u"
      )
    );

    const seq = Number(/^#(?<seq>\d+)/u.exec(line ?? "")?.groups?.["seq"]);
    const full = await call("event", { seq });
    const event = JSON.parse(full.text) as {
      detail: { body: string; requestHeaders: Record<string, string> };
    };

    expect(event.detail.body).toBe(await refused.text());
    expect(event.detail.requestHeaders["authorization"]).toBe(
      "Bearer [redacted]"
    );

    const failures = await call("events", {
      since: "bob writes a note",
      failed: true
    });

    expect(failures.text).toBe(line);
  });

  // A list is bounded, so the model has to be told there's more, and how to get it, rather than assume it saw everything.
  it("says when a list has more, and how to read before it", async () => {
    const latest = await call("events", { limit: 2 });
    const lines = latest.text.split("\n");
    const first = /^#(?<seq>\d+)/u.exec(lines[0] ?? "")?.groups?.["seq"];

    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe(
      `(More match before #${String(first)}: call again with "until": ${String(first)}, or narrow the filters.)`
    );

    const before = await call("events", { until: Number(first), limit: 1 });

    expect(Number(/^#(?<seq>\d+)/u.exec(before.text)?.groups?.["seq"])).toBe(
      Number(first) - 1
    );
  });

  it("says what's running", async () => {
    const status = JSON.parse((await call("status")).text) as {
      accounts: number;
    };

    expect(status.accounts).toBe(2);
    expect((await call("groups")).text).toBe("No groups.");
  });

  // An agent seeding a login needs a password, but it has to ask for one: an account made or listed doesn't show it.
  it("makes accounts and seeds them, and shows a password only when asked", async () => {
    const made = await call("create_account", {
      name: "carol",
      password: PASSWORD
    });

    expect(made.text).toMatch(
      /^carol carol\.test did:plc:\S+ https:\/\/carol\.terrarium\.test local=\S+ cirrus$/u
    );
    expect((await call("accounts")).text.split("\n")).toHaveLength(3);

    const asked = await answer(client, "accounts", { passwords: true });

    expect(asked.text).toContain(`password=${PASSWORD}`);

    const seeded = await call("seed_records", {
      account: "carol",
      records: [
        {
          collection: "com.example.note",
          rkey: "first",
          record: { text: "hello" }
        }
      ]
    });

    expect(seeded.text).toContain("/com.example.note/first");

    const did = made.text.split(" ")[2] ?? "";
    const response = await server.terrarium.fetch(
      new Request(
        `https://carol.terrarium.test/xrpc/com.atproto.repo.getRecord?repo=${did}&collection=com.example.note&rkey=first`
      )
    );

    expect(
      ((await response.json()) as { value: { text: string } }).value.text
    ).toBe("hello");
  });

  it("switches Jetstream's faults on and off", async () => {
    expect(
      JSON.parse((await call("jetstream", { action: "pause" })).text)
    ).toMatchObject({ paused: true });
    expect(
      JSON.parse((await call("jetstream", { action: "resume" })).text)
    ).toMatchObject({ paused: false });
    expect(
      (await call("jetstream", { action: "ignore", account: "bob" })).text
    ).toContain(bob.did);
    expect(
      (await call("jetstream", { action: "heed", account: "bob" })).text
    ).not.toContain(bob.did);
    await expect(call("jetstream", { action: "ignore" })).resolves.toEqual({
      text: '"ignore" needs an account.',
      isError: true
    });
  });

  // A model fixes its call from the error it's given, so it gets the control API's own words, and a refused input is refused before anything changes.
  it("answers what the control API refuses as a tool error, in its words", async () => {
    await expect(
      call("create_group", { name: "club", founder: "alice" })
    ).resolves.toEqual({
      text: "This sandbox has no group host: start it with `groupHost: { command }` or `groupHost: { worker }`.",
      isError: true
    });
    await expect(
      call("group_member", {
        group: "club",
        account: "bob",
        step: "join"
      })
    ).resolves.toEqual({
      text: "There's no group called club.",
      isError: true
    });
    await expect(call("event", { seq: 99_999 })).resolves.toEqual({
      text: "There's no event 99999.",
      isError: true
    });
    expect((await call("events", { limit: 0 })).isError).toBe(true);
    expect((await call("events", { since: "never marked" })).text).toBe(
      "There's no mark called never marked."
    );
  });

  it("never shows a token or a password it wasn't asked for", () => {
    const everything = outputs.join("\n");

    expect(outputs.length).toBeGreaterThan(15);
    expect(everything).not.toContain(SIGNATURE);
    expect(everything).not.toContain(PASSWORD);
    expect(everything).not.toContain("password=");
  });
});

describe("terrarium mcp without a sandbox", () => {
  /** A port nothing listens on. */
  let nowhere: string;
  let client: Client;

  beforeAll(async () => {
    nowhere = `http://127.0.0.1:${String(await freePorts())}`;
    client = await connect(nowhere);
  }, PROCESS_HOOK_MS);

  afterAll(async () => {
    await client?.close();
  }, PROCESS_HOOK_MS);

  // Every tool, not just status: an agent may call any of them first.
  it("says plainly from every tool that no sandbox is running, and how to start one", async () => {
    const args: Record<string, Record<string, unknown>> = {
      event: { seq: 1 },
      mark: { label: "x" },
      create_account: { name: "x" },
      seed_records: {
        account: "x",
        records: [{ collection: "x", record: {} }]
      },
      create_group: { name: "x", founder: "x" },
      group_member: { group: "x", account: "x", step: "join" },
      seed_group_records: {
        group: "x",
        records: [{ collection: "x", record: {} }]
      },
      jetstream: { action: "pause" }
    };

    for (const name of [...READ_TOOLS, ...ACTING_TOOLS]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one client, one call at a time.
      const said = await answer(client, name, args[name] ?? {});

      expect(said.isError).toBe(true);
      expect(said.text).toMatch(
        new RegExp(
          `^No Terrarium sandbox is answering at ${nowhere}\\. Start one with \`terrarium start\``,
          "u"
        )
      );
    }
  });
});
