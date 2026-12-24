import {
  fromJsonSchema,
  McpServer,
  type CallToolResult,
  type JsonSchemaType,
  type StandardSchemaWithJSON,
  type ToolAnnotations
} from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import * as v from "valibot";
import manifest from "../package.json" with { type: "json" };
import { EVENT_KINDS } from "./events";

/**
 * `terrarium mcp`: a running sandbox's control API as tools, over stdio, for a coding agent working on an app that's tested in the sandbox. A thin client of the control API, as the CLI is: it keeps nothing, starts nothing, and each tool is one call. Its answers are the event log's own short forms, a line an event, so finding out why something failed costs few tokens: a summary since a mark, the failures in it, and only the one event that matters in full.
 */

const DEFAULT_LIMIT = 50;

/** How many events a list may ask for at once, so one call can't fill an agent's context. */
const MAX_LIMIT = 500;

/** The control API's answer, or what it refused with, in its words. */
const ask = async (
  base: string,
  path: string,
  body?: unknown
): Promise<string> => {
  const response = await fetch(
    `${base}${path}`,
    body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body)
        }
  ).catch((error: unknown) => {
    throw new Error(
      `No Terrarium sandbox is answering at ${base}. Start one with \`terrarium start\` in the project (it keeps running, so start it in the background), then call this again. If it runs somewhere else, start this MCP server with --url or TERRARIUM_URL set to its control API.`,
      { cause: error }
    );
  });
  const text = await response.text();

  if (!response.ok) {
    let refused: unknown;

    try {
      refused = JSON.parse(text);
    } catch {
      // Not the control API's JSON: its text is what there is.
    }

    const parsed = v.safeParse(v.object({ error: v.string() }), refused);

    throw new Error(parsed.success ? parsed.output.error : text);
  }

  return text;
};

const accountSchema = v.object({
  name: v.string(),
  did: v.string(),
  handle: v.string(),
  engine: v.string(),
  pds: v.exactOptional(v.string()),
  endpoint: v.string(),
  local: v.exactOptional(v.string()),
  password: v.string()
});

const referencePdsSchema = v.object({
  name: v.string(),
  endpoint: v.string(),
  did: v.string(),
  handleDomain: v.string(),
  local: v.exactOptional(v.string())
});

const groupSchema = v.object({
  name: v.string(),
  did: v.string(),
  handle: v.string(),
  endpoint: v.string(),
  local: v.exactOptional(v.string()),
  founder: v.string()
});

const query = (
  filters: Readonly<
    Record<string, string | number | boolean | readonly string[] | undefined>
  >
): string => {
  const params = new URLSearchParams();

  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined && value !== false) {
      params.set(key, Array.isArray(value) ? value.join(",") : String(value));
    }
  }

  return params.size > 0 ? `?${params.toString()}` : "";
};

const said = (text: string): CallToolResult => ({
  content: [{ type: "text", text }]
});

/** Each line names the account as the other tools take it, then where it is. */
const accountLine = (
  account: v.InferOutput<typeof accountSchema>,
  password: boolean
): string =>
  [
    account.name,
    account.handle,
    account.did,
    account.endpoint,
    ...(account.local === undefined ? [] : [`local=${account.local}`]),
    account.engine,
    ...(account.pds === undefined ? [] : [`pds=${account.pds}`]),
    ...(password ? [`password=${account.password}`] : [])
  ].join(" ");

const groupLine = (group: v.InferOutput<typeof groupSchema>): string =>
  [
    group.name,
    group.handle,
    group.did,
    group.endpoint,
    ...(group.local === undefined ? [] : [`local=${group.local}`]),
    `founder=${group.founder}`
  ].join(" ");

/** Only reads the sandbox: a client can allow it without asking. */
const READS: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };

/** Changes the sandbox, and nothing outside it. */
const ACTS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false
};

const bound = (what: string): JsonSchemaType => ({
  type: ["string", "integer"],
  description: `Only events ${what} this one: its seq (12), or a mark's label ("signs in"), the latest mark with that label.`
});

const component: JsonSchemaType = {
  type: "string",
  description:
    'Only events from or to this component: "pds:alice", "host:groups", "plc", "jetstream", "network", "refused", or a family such as "pds" for every PDS.'
};

const named = (description: string): JsonSchemaType => ({
  type: "string",
  minLength: 1,
  description
});

/** A tool's input: an object of these properties, nothing else. */
const input = <T>(
  properties: Readonly<Record<string, JsonSchemaType>>,
  required: readonly string[] = []
): StandardSchemaWithJSON<T, T> =>
  fromJsonSchema<T>({
    type: "object",
    properties: { ...properties },
    required: [...required],
    additionalProperties: false
  });

interface Bounds {
  readonly since?: string | number;
  readonly until?: string | number;
  readonly component?: string;
}

const INSTRUCTIONS =
  "Terrarium is the local ATProto sandbox (PLC directory, PDSes, Jetstream, group hosts) that this project's tests and dev server run against. To find out why something failed: events_summary (since the mark you dropped, if you did), then event with a failure's #seq for its headers and body. Before reproducing something, drop a mark so the summary covers only what follows. status says whether a sandbox is running and where.";

/** The MCP server, its tools asking the control API at `url`. */
const createMcpServer = (url: string): McpServer => {
  const server = new McpServer(
    { name: "terrarium", version: manifest.version },
    { instructions: INSTRUCTIONS }
  );

  server.registerTool(
    "events_summary",
    {
      description:
        "Start here when something in the sandbox failed. Sums up the event log in a few lines: how many events of each kind, how many requests failed, went to the real network or were refused, how many were refused as the protocol expects (a DPoP nonce asked for, an expired token, a record or handle that isn't there: not failures, but many of one, or one you didn't expect, can be the cause), the marks, and the last 20 failures, one line each as `#seq time ! kind from→to what` (a failed request's line has its status, error and how it was authenticated); then the requests in flight for over 2 s now, oldest first, each waiting for an answer or answered but not yet delivered to the browser, which is where a hang shows. Typical first call: { \"since\": \"<the mark you dropped>\" }, or {} for the whole log. Then call event with a failure's seq to see it in full.",
      inputSchema: input<Bounds>({
        since: bound("after"),
        until: bound("before"),
        component
      }),
      annotations: READS
    },
    async (args) =>
      said(
        await ask(url, `/events/summary${query({ ...args, format: "text" })}`)
      )
  );

  server.registerTool(
    "events",
    {
      description: `The event log, one line an event, oldest first: requests between the sandbox's services (method, URL, status, time, error), components starting, stopping and what they print, PLC operations, firehose and Jetstream events, and marks. Never bodies or headers: use event for those. Narrow it rather than paging: { "failed": true } for only what went wrong, "since" a mark, "component" for one service, "kind" for some kinds. Gives the latest ${String(DEFAULT_LIMIT)} that match unless "limit" says otherwise, and says when earlier ones match too.`,
      inputSchema: input<
        Bounds & {
          readonly kind?: readonly string[];
          readonly failed?: boolean;
          readonly expected?: boolean;
          readonly limit?: number;
        }
      >({
        since: bound("after"),
        until: bound("before"),
        kind: {
          type: "array",
          items: { enum: [...EVENT_KINDS] },
          description:
            "Only these kinds: request (between services, or out of the sandbox), lifecycle (a component starting, stopping or crashing), output (what a component printed), plc, firehose, jetstream, mark."
        },
        component,
        failed: {
          type: "boolean",
          description:
            "Only what went wrong: requests answered 400 or more, but for those refused as the protocol expects, or never answered; refused PLC operations; processes that exited on their own."
        },
        expected: {
          type: "boolean",
          description:
            "Only requests refused as the protocol expects, which failed leaves out and their lines mark with ~: use_dpop_nonce, ExpiredToken, RecordNotFound, HandleNotFound, CursorTooOld, UpgradeRequired."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_LIMIT,
          description: `At most this many, the latest (default ${String(DEFAULT_LIMIT)}).`
        }
      }),
      annotations: READS
    },
    async ({ limit = DEFAULT_LIMIT, ...filters }) => {
      // One more than asked for, to know whether there are more.
      const listed = await ask(
        url,
        `/events${query({ ...filters, limit: limit + 1, format: "text" })}`
      );
      const lines = listed.split("\n");

      if (lines.length <= limit) {
        return said(listed);
      }

      const shown = lines.slice(1);
      const first = /^#(?<seq>\d+)/u.exec(shown[0] ?? "")?.groups?.["seq"];

      return said(
        `${shown.join("\n")}\n(More match before #${String(first)}: call again with "until": ${String(first)}, or narrow the filters.)`
      );
    }
  );

  server.registerTool(
    "event",
    {
      description:
        "One event in full, as JSON, by its seq (the number after # in events or events_summary). The only place a request's query and headers (each value not known to be safe redacted) and what a refusal's body said appear: use it on a failure to see what the service that refused it said.",
      inputSchema: input<{ readonly seq: number }>(
        { seq: { type: "integer", minimum: 1, description: "Its seq." } },
        ["seq"]
      ),
      annotations: READS
    },
    async ({ seq }) => said(await ask(url, `/events/${String(seq)}`))
  );

  server.registerTool(
    "status",
    {
      description:
        "Whether a sandbox is running, and where: its PLC directory's and Jetstream's URLs and local ports, how many accounts it has, its reference PDSes and where each is, if it has any, and its group host and how many groups, if it has one. Every other tool says so too when none is running.",
      annotations: READS
    },
    async () => said(await ask(url, "/health"))
  );

  server.registerTool(
    "accounts",
    {
      description:
        'The sandbox\'s accounts, a line each: name (what the other tools take), handle, DID, PDS URL, its local port, and its PDS engine, with which reference PDS (pds=) for one on the reference engine. Passwords are left out: pass { "passwords": true } only when you need one to sign in as an account.',
      inputSchema: input<{ readonly passwords?: boolean }>({
        passwords: {
          type: "boolean",
          description: "Show each account's password too."
        }
      }),
      annotations: READS
    },
    async ({ passwords = false }) => {
      const accounts = v.parse(
        v.array(accountSchema),
        JSON.parse(await ask(url, "/accounts"))
      );

      return said(
        accounts.length > 0
          ? accounts.map((each) => accountLine(each, passwords)).join("\n")
          : "No accounts. Make one with create_account."
      );
    }
  );

  server.registerTool(
    "groups",
    {
      description:
        "The groups on the sandbox's group hosts (Atmosphere Groups), a line each: name (what the other tools take), handle, DID, host, its local port, and the account that founded it.",
      annotations: READS
    },
    async () => {
      const groups = v.parse(
        v.array(groupSchema),
        JSON.parse(await ask(url, "/groups"))
      );

      return said(
        groups.length > 0 ? groups.map(groupLine).join("\n") : "No groups."
      );
    }
  );

  server.registerTool(
    "mark",
    {
      description:
        'Drop a labelled mark into the event log before reproducing something, so { "since": "<label>" } in events_summary or events reads only what happened after it. A label used again names its latest mark.',
      inputSchema: input<{ readonly label: string }>(
        { label: named('What comes next, such as "alice signs in".') },
        ["label"]
      ),
      annotations: ACTS
    },
    async (body) => said(await ask(url, "/events/marks", body))
  );

  server.registerTool(
    "create_account",
    {
      description:
        'Make an account, on a PDS of its own: <name>.test at https://<name>.terrarium.test. Its password is the one given, or "password". Answers with its line, as accounts gives it.',
      inputSchema: input<{
        readonly name: string;
        readonly handle?: string;
        readonly password?: string;
        readonly engine?: "cirrus" | "reference";
        readonly pds?: string;
      }>(
        {
          name: named('A short name, such as "alice".'),
          handle: named(
            "Its handle (default <name>.test). A real domain works: only its handle lookups are answered, inside the sandbox."
          ),
          password: named('Its password (default "password").'),
          engine: {
            enum: ["cirrus", "reference"],
            description:
              'Its PDS: "cirrus" (the default), or "reference", Bluesky\'s reference PDS every account on it shares, if the project has @atproto/pds installed.'
          },
          pds: named(
            'Which reference PDS it\'s on, started if it isn\'t running: "east" puts it at https://east.terrarium.test as <name>.east.test. "reference" when left out. Naming one puts it on the reference engine.'
          )
        },
        ["name"]
      ),
      annotations: ACTS
    },
    async (body) =>
      said(
        accountLine(
          v.parse(accountSchema, JSON.parse(await ask(url, "/accounts", body))),
          false
        )
      )
  );

  server.registerTool(
    "start_reference_pds",
    {
      description:
        "Start a reference PDS (Bluesky's, if the project has @atproto/pds installed) with no accounts on it yet, as a second hosting provider: \"east\" is at https://east.terrarium.test and vouches for handles under .east.test, so an app's sign-up flow can make accounts there. Answers with its name, URL, DID, handle domain and local port. One already running is left as it is.",
      inputSchema: input<{ readonly name?: string }>({
        name: named('A short name, such as "east". "reference" when left out.')
      }),
      annotations: { ...ACTS, idempotentHint: true }
    },
    async (body) => {
      const pds = v.parse(
        referencePdsSchema,
        JSON.parse(await ask(url, "/reference-pdses", body))
      );

      return said(
        [
          pds.name,
          pds.endpoint,
          pds.did,
          `handles=.${pds.handleDomain}`,
          ...(pds.local === undefined ? [] : [`local=${pds.local}`])
        ].join(" ")
      );
    }
  );

  server.registerTool(
    "seed_records",
    {
      description:
        "Write records to an account's repo. $type defaults to the collection, and a record without an rkey gets a TID; one whose rkey is already there is replaced. Answers with each record's URI and CID.",
      inputSchema: input<{
        readonly account: string;
        readonly records: ReadonlyArray<{
          readonly collection: string;
          readonly rkey?: string;
          readonly record: Readonly<Record<string, unknown>>;
        }>;
      }>(
        {
          account: named("The account's name."),
          records: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              properties: {
                collection: named('Its NSID, such as "com.example.note".'),
                rkey: named("Its record key."),
                record: { type: "object", description: "The record." }
              },
              required: ["collection", "record"],
              additionalProperties: false
            }
          }
        },
        ["account", "records"]
      ),
      annotations: { ...ACTS, destructiveHint: true }
    },
    async ({ account, records }) =>
      said(
        await ask(
          url,
          `/accounts/${encodeURIComponent(account)}/records`,
          records
        )
      )
  );

  server.registerTool(
    "create_group",
    {
      description:
        "Start a group on the sandbox's group host, <name>.groups.test, with an account as its founder and first admin, as the founder's app would. The sandbox needs a group host (status says).",
      inputSchema: input<{
        readonly name: string;
        readonly founder: string;
        readonly joinPolicy?: "open" | "approval" | "invite";
      }>(
        {
          name: named('A short name, such as "club".'),
          founder: named("The name of the account that starts it."),
          joinPolicy: {
            enum: ["open", "approval", "invite"],
            description:
              'How someone gets in: "open" (at once), "approval" (the default: an admin admits them) or "invite".'
          }
        },
        ["name", "founder"]
      ),
      annotations: ACTS
    },
    async (body) => said(await ask(url, "/groups", body))
  );

  server.registerTool(
    "group_member",
    {
      description:
        'One step of an account joining a group, as the apps involved would take it: "invite", the founder invites it (answers the invite\'s URI); "join", the account asks (let in at once if the group is open, or with an invite\'s URI under any policy); "admit", the founder lets it in, or changes its roles; "confirm", the account writes its own side of the membership, as its app does once it\'s in.',
      inputSchema: input<{
        readonly group: string;
        readonly account: string;
        readonly step: "invite" | "join" | "admit" | "confirm";
        readonly roles?: readonly string[];
        readonly invite?: string;
      }>(
        {
          group: named("The group's name."),
          account: named("The account's name."),
          step: { enum: ["invite", "join", "admit", "confirm"] },
          invite: named(
            'For "join": the URI of an invite to redeem, as "invite" answered it.'
          ),
          roles: {
            type: "array",
            items: { type: "string" },
            description:
              'For "admit": its roles ("member" is always one), such as ["poster"].'
          }
        },
        ["group", "account", "step"]
      ),
      annotations: ACTS
    },
    async ({ group, step, ...body }) =>
      said(await ask(url, `/groups/${encodeURIComponent(group)}/${step}`, body))
  );

  server.registerTool(
    "seed_group_records",
    {
      description:
        "Write records to a group's public repo, as its founder's app writes them as the group, signed in over the group host's OAuth. $type defaults to the collection, and a record without an rkey gets a TID; one whose rkey is already there is replaced. Answers with each record's URI and CID.",
      inputSchema: input<{
        readonly group: string;
        readonly records: ReadonlyArray<{
          readonly collection: string;
          readonly rkey?: string;
          readonly record: Readonly<Record<string, unknown>>;
        }>;
      }>(
        {
          group: named("The group's name."),
          records: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              properties: {
                collection: named('Its NSID, such as "com.example.menu".'),
                rkey: named("Its record key."),
                record: { type: "object", description: "The record." }
              },
              required: ["collection", "record"],
              additionalProperties: false
            }
          }
        },
        ["group", "records"]
      ),
      annotations: { ...ACTS, destructiveHint: true }
    },
    async ({ group, records }) =>
      said(
        await ask(url, `/groups/${encodeURIComponent(group)}/records`, records)
      )
  );

  server.registerTool(
    "jetstream",
    {
      description:
        'Make Jetstream misbehave as a real relay does, to test what the app does about it: "pause" holds every event back, as a relay that has fallen behind; "resume" delivers what was held; "ignore" stops carrying an account\'s events, as a relay that drops its PDS; "heed" carries them again (what was missed stays missed). Answers with what\'s switched on.',
      inputSchema: input<{
        readonly action: "pause" | "resume" | "ignore" | "heed";
        readonly account?: string;
      }>(
        {
          action: { enum: ["pause", "resume", "ignore", "heed"] },
          account: named('For "ignore" and "heed": the account\'s name.')
        },
        ["action"]
      ),
      annotations: { ...ACTS, idempotentHint: true }
    },
    async ({ action, account }) => {
      if (action === "pause" || action === "resume") {
        return said(await ask(url, `/jetstream/${action}`, {}));
      }

      if (account === undefined) {
        throw new Error(`"${action}" needs an account.`);
      }

      return said(
        await ask(
          url,
          `/jetstream/${action}/${encodeURIComponent(account)}`,
          {}
        )
      );
    }
  );

  return server;
};

/** Serve the tools over stdio until the client goes. */
export const serveMcp = async (url: string): Promise<void> => {
  await createMcpServer(url).connect(new StdioServerTransport());
};
