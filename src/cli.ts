#!/usr/bin/env node
import { readdir, readFile, stat } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import {
  argument,
  command,
  description,
  env,
  name,
  option,
  parse,
  printErrors,
  printHelp,
  printVersion,
  schema,
  toggle,
  version
} from "@bomb.sh/router";
import { intro, log, outro, spinner } from "@clack/prompts";
import * as v from "valibot";
import manifest from "../package.json" with { type: "json" };
import { openBrowser } from "./browser";
import { loadConfig, provision, type TerrariumConfig } from "./config";
import { inert } from "./inert";
import { run } from "./run";
import {
  DEFAULT_CONTROL_PORT,
  onFreePorts,
  startServer,
  type ServerOptions
} from "./server";
import { DEFAULT_HOST } from "./terrarium";

/**
 * `terrarium`: start a sandbox, then make accounts and seed them from another shell. Every command but `start` talks to the running sandbox's control API and prints JSON, for scripts and agents to read.
 */

const DEFAULT_URL = `http://${DEFAULT_HOST}:${String(DEFAULT_CONTROL_PORT)}`;

const url = option(
  name("url"),
  description(`Where the sandbox's control API is (default ${DEFAULT_URL})`),
  schema(v.optional(v.string(), DEFAULT_URL)),
  env("TERRARIUM_URL")
);

// Left unset unless given, so a Vite config's Terrarium options can fill them.
const dir = option(
  name("dir"),
  description("Where to keep accounts and data (default .terrarium)"),
  schema(v.optional(v.string()))
);

const host = option(
  name("host"),
  description(
    `The host every service is addressed by (default ${DEFAULT_HOST})`
  ),
  schema(v.optional(v.string()))
);

const port = option(
  name("port"),
  description(
    `The control API's port (default ${String(DEFAULT_CONTROL_PORT)}), which the rest of the sandbox's follow unless the config names them, or 0 for a free one for each`
  ),
  schema(v.optional(v.number()))
);

const config = option(
  name("config"),
  description(
    "A Vite config whose Terrarium plugin names the accounts to make, and where the sandbox runs (default vite.config.* here, if there is one)"
  ),
  schema(v.optional(v.string()))
);

const since = option(
  name("since"),
  description("Only events after this one: its seq, or a mark's label"),
  schema(v.optional(v.string()))
);

const until = option(
  name("until"),
  description("Only events before this one: its seq, or a mark's label"),
  schema(v.optional(v.string()))
);

const component = option(
  name("component"),
  description(
    'Only events from or to this component, such as pds:alice, or "pds" for every PDS'
  ),
  schema(v.optional(v.string()))
);

const json = toggle(name("json"), description("Print JSON, for machines"));

const app = command(
  name("terrarium"),
  description(
    "An Atmosphere in a box: a PLC directory and a PDS per account, on this machine."
  ),
  version(manifest.version),
  command(
    name("start"),
    description("Start a sandbox and keep it running"),
    option(
      name("unowned"),
      description(
        'What the sandbox\'s proxy does with a request for anywhere else, a browser\'s included: "network" (the default) or "refuse"'
      ),
      schema(v.optional(v.picklist(["network", "refuse"])))
    ),
    config,
    dir,
    host,
    port
  ),
  command(
    name("run"),
    description(
      'Run a command inside the sandbox, such as "yarn dev": its Node processes reach the sandbox at the network\'s addresses. Uses the sandbox at --url, or starts one for the command and stops it after. In CI (when CI is set), it uses only one that --url or TERRARIUM_URL names, and starts its own on free ports otherwise'
    ),
    argument(name("command"), schema(v.string())),
    option(
      name("unowned"),
      description(
        'What the command\'s requests to anywhere else do, and those through the proxy of a sandbox started for it: "network" (the default) or "refuse"'
      ),
      schema(v.optional(v.picklist(["network", "refuse"])))
    ),
    toggle(
      name("proxy"),
      description(
        "Send what the command's programs that aren't Node ask for through the sandbox's proxy, trusting its certificates: for a Go or Python suite, or curl. It sets the variables such programs read (HTTPS_PROXY, SSL_CERT_FILE and the like), so one that reads none isn't reached"
      )
    ),
    option(
      name("timeout"),
      description(
        "End the command, with everything it started, once the run has taken this many milliseconds, and exit with 124 (default no limit)"
      ),
      // As long as a timer can be.
      schema(
        v.optional(v.pipe(v.number(), v.minValue(1), v.maxValue(2_147_483_647)))
      )
    ),
    option(
      name("url"),
      description(
        "Where a running sandbox's control API would be (default the --host and --port it would start on, or none in CI)"
      ),
      schema(v.optional(v.string())),
      env("TERRARIUM_URL")
    ),
    config,
    dir,
    host,
    port
  ),
  command(
    name("accounts"),
    description("List accounts: DIDs, handles, PDS URLs and passwords"),
    url,
    command(
      name("create"),
      description("Make an account, on its own PDS"),
      argument(name("name"), schema(v.string())),
      option(
        name("handle"),
        description(
          "Its handle (default <name>.test); a real domain works, and only its handle lookups are answered"
        ),
        schema(v.optional(v.string()))
      ),
      option(
        name("password"),
        description('Its password (default "password")'),
        schema(v.optional(v.string()))
      ),
      option(
        name("engine"),
        description(
          'Its PDS: "cirrus" (the default), a Cirrus of its own, or "reference", the reference PDS every account on it shares (install @atproto/pds to use it)'
        ),
        schema(v.optional(v.picklist(["cirrus", "reference"])))
      ),
      option(
        name("pds"),
        description(
          "Which reference PDS it's on (default reference), started if it isn't running: east puts it at https://east.terrarium.test as <name>.east.test. Implies --engine reference"
        ),
        schema(v.optional(v.string()))
      ),
      url
    )
  ),
  command(
    name("reference-pdses"),
    description(
      "List the reference PDSes: each one's name, URL, DID, handle domain and local port"
    ),
    url,
    command(
      name("start"),
      description(
        "Start a reference PDS with no accounts on it yet, such as one an app's sign-up flow is pointed at: <name> is at https://<name>.terrarium.test, its accounts' handles under <name>.test (install @atproto/pds to use it)"
      ),
      argument(name("name"), schema(v.optional(v.string()))),
      url
    )
  ),
  command(
    name("seed"),
    description(
      'Write records to an account\'s repo, from a JSON file or "-" for stdin: [{ collection, rkey?, record }]'
    ),
    argument(name("name"), schema(v.string())),
    argument(name("file"), schema(v.string())),
    url
  ),
  command(
    name("lexicons"),
    description(
      "Publish lexicons from an account, as the network finds them: each in its repo, and its domain's _lexicon record naming its DID. From a lexicon's JSON file, or a directory of them"
    ),
    argument(name("name"), schema(v.string())),
    argument(name("path"), schema(v.string())),
    url
  ),
  command(
    name("groups"),
    description(
      "List the groups on the sandbox's group host (its groupHost, set in the Vite config)"
    ),
    url,
    command(
      name("create"),
      description(
        "Start a group, <name>.groups.test, with an account as its founder and first admin"
      ),
      argument(name("name"), schema(v.string())),
      option(
        name("founder"),
        description("The account that starts it"),
        schema(v.string())
      ),
      option(
        name("policy"),
        description(
          'How someone gets in: "open", "approval" (the default) or "invite"'
        ),
        schema(v.optional(v.picklist(["open", "approval", "invite"])))
      ),
      url
    ),
    command(
      name("invite"),
      description(
        "Invite an account to a group, as its founder's app would: an invite in the account's inbox, whose URI join --invite redeems"
      ),
      argument(name("group"), schema(v.string())),
      argument(name("account"), schema(v.string())),
      url
    ),
    command(
      name("join"),
      description(
        "Ask to join a group as an account, as its app would: admitted at once if it's open or with an invite, or waiting"
      ),
      argument(name("group"), schema(v.string())),
      argument(name("account"), schema(v.string())),
      option(
        name("invite"),
        description("The URI of an invite to redeem, as invite printed it"),
        schema(v.optional(v.string()))
      ),
      url
    ),
    command(
      name("seed"),
      description(
        "Write records to a group's public repo, as its founder's app writes them as the group, from a JSON file or \"-\" for stdin: [{ collection, rkey?, record }]"
      ),
      argument(name("group"), schema(v.string())),
      argument(name("file"), schema(v.string())),
      url
    ),
    command(
      name("admit"),
      description(
        "Let an account that asked to join into a group, or change a member's roles, as its founder: its membership, which is all the group writes"
      ),
      argument(name("group"), schema(v.string())),
      argument(name("account"), schema(v.string())),
      option(
        name("roles"),
        description("Its roles, comma-separated (member is always one)"),
        schema(v.optional(v.string()))
      ),
      url
    ),
    command(
      name("confirm"),
      description(
        "Write an account's side of its membership, its confirmation, as its app does once it's let in"
      ),
      argument(name("group"), schema(v.string())),
      argument(name("account"), schema(v.string())),
      url
    )
  ),
  command(
    name("jetstream"),
    description("Whether Jetstream is paused, and which accounts it ignores"),
    url,
    command(
      name("pause"),
      description(
        "Hold every event back, as a relay that has fallen behind does"
      ),
      url
    ),
    command(name("resume"), description("Deliver what was held back"), url),
    command(
      name("ignore"),
      description(
        "Stop carrying an account's events, as a relay that drops its PDS does"
      ),
      argument(name("name"), schema(v.string())),
      url
    ),
    command(
      name("heed"),
      description("Carry an ignored account's events again"),
      argument(name("name"), schema(v.string())),
      url
    )
  ),
  command(
    name("apps"),
    description(
      "Apps running elsewhere on the LAN, such as a dev server on someone's laptop, that the sandbox has put at .internal hosts"
    ),
    url,
    command(
      name("add"),
      description(
        "Put an app inside the sandbox: every PDS, and every browser using the sandbox's proxy, reaches <host> (such as myapp.internal) at <address> (such as http://192.168.1.20:5173)"
      ),
      argument(name("host"), schema(v.string())),
      argument(name("address"), schema(v.string())),
      url
    ),
    command(
      name("remove"),
      description("Take an app out of the sandbox"),
      argument(name("host"), schema(v.string())),
      url
    )
  ),
  command(
    name("browser"),
    description(
      "Open Chrome (or Edge, Brave, Chromium) on the sandbox at --url, which can be on another machine: through its proxy, trusting its certificates, in a profile of its own"
    ),
    argument(name("page"), schema(v.optional(v.string()))),
    option(
      name("chrome"),
      description(
        "The browser to start (default the first Chrome, Edge, Brave or Chromium found)"
      ),
      schema(v.optional(v.string())),
      env("CHROME_PATH")
    ),
    option(
      name("profile"),
      description(
        "Its profile directory, kept between launches (default one per sandbox in the system's temporary directory)"
      ),
      schema(v.optional(v.string()))
    ),
    url
  ),
  command(
    name("events"),
    description(
      "The sandbox's event log, one line an event, the latest 50: requests between its services and where they went, each component starting and what it prints, PLC operations, firehose events and what Jetstream did with them, and marks"
    ),
    since,
    until,
    option(
      name("kind"),
      description(
        "Only these kinds, comma-separated: request, lifecycle, output, plc, firehose, jetstream, mark"
      ),
      schema(v.optional(v.string()))
    ),
    component,
    toggle(name("failed"), description("Only what went wrong")),
    toggle(
      name("expected"),
      description(
        "Only requests refused as the protocol expects, which --failed leaves out: a DPoP nonce asked for, an expired token, a record or handle that isn't there"
      )
    ),
    option(
      name("limit"),
      description("At most this many, the latest (default 50)"),
      schema(v.optional(v.number()))
    ),
    json,
    url,
    command(
      name("summary"),
      description(
        "How many events of each kind, how many requests failed or left the sandbox, the marks, the latest failures, and the requests in flight for over 2 s"
      ),
      since,
      until,
      component,
      json,
      url
    ),
    command(
      name("show"),
      description(
        "One event in full, as JSON: with its headers, secrets taken out, and the start of a refusal's body"
      ),
      argument(name("seq"), schema(v.string())),
      url
    ),
    command(
      name("mark"),
      description(
        "Drop a labelled mark into the log, to read what happens after it with --since"
      ),
      argument(name("label"), schema(v.string())),
      url
    )
  ),
  command(
    name("mcp"),
    description(
      "Serve the sandbox at --url to a coding agent as MCP tools, over stdio: its event log, accounts and groups to read, and marks, accounts, records, groups and Jetstream faults to make. Needs @modelcontextprotocol/server installed"
    ),
    url
  ),
  command(name("health"), description("Check the sandbox is up"), url)
);

/** An event query as the control API takes it. */
const eventQuery = (
  filters: Readonly<Record<string, string | number | boolean | undefined>>
): string => {
  const query = new URLSearchParams();

  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined && value !== false) {
      query.set(key, String(value));
    }
  }

  return query.size > 0 ? `?${query.toString()}` : "";
};

const call = async (
  base: string,
  path: string,
  init?: RequestInit
): Promise<void> => {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: { "content-type": "application/json" }
  }).catch((error: unknown) => {
    throw new Error(
      `No sandbox at ${base} (${String(error)}). Start one with \`terrarium start\`.`,
      { cause: error }
    );
  });
  const body = await response.text();

  if (response.ok) {
    console.log(inert(body));
  } else {
    console.error(inert(body));
    process.exitCode = 1;
  }
};

interface Flags {
  readonly config?: string | undefined;
  readonly dir?: string | undefined;
  readonly host?: string | undefined;
  readonly port?: number | undefined;
}

/** The sandbox's settings: the flags given, then the Vite config's Terrarium options, then the defaults. */
const configure = async (
  flags: Flags
): Promise<TerrariumConfig & { dir: string; host: string; port: number }> => {
  const found = await loadConfig(flags.config);

  return {
    ...(flags.port === 0 ? onFreePorts({ ...found }) : found),
    dir: flags.dir ?? found?.dir ?? ".terrarium",
    host: flags.host ?? found?.host ?? DEFAULT_HOST,
    port: flags.port ?? found?.port ?? DEFAULT_CONTROL_PORT
  };
};

const start = async (
  flags: Flags & Pick<ServerOptions, "unowned">
): Promise<void> => {
  const {
    accounts: wanted,
    groups,
    referencePdses,
    // The dev server's: the proxy is told by the flag alone.
    unowned: _,
    ...options
  } = await configure(flags);
  // A person at a terminal gets a summary; a script or an agent gets one line of JSON to read.
  const human = process.stdout.isTTY;
  const progress = human ? spinner() : undefined;

  if (human) {
    intro("terrarium");
  }

  progress?.start(`Starting the sandbox in ${options.dir}`);

  const server = await startServer({ ...options, unowned: flags.unowned });

  try {
    await provision(server.url, wanted, groups, referencePdses);
  } catch (error) {
    await server.close();
    throw error;
  }

  const accounts = server.terrarium.accounts();

  if (human) {
    progress?.stop(`Sandbox running, ${String(accounts.length)} accounts`);
    log.info(
      `Control API  ${server.url}\nPLC          ${server.terrarium.plcUrl}  (local: ${server.plcUrl})\nJetstream    ${server.terrarium.jetstreamUrl}  (local: ${server.jetstreamUrl})\nProxy        ${server.proxy.url}  (for browsers: terrarium browser --url ${server.url})`
    );

    for (const account of accounts) {
      log.step(
        `${account.handle}  ${account.endpoint}  (local: ${account.local ?? "none"})  ${account.did}`
      );
    }

    // On every address this machine has: say which ones the rest of the room can use.
    if (options.host === "0.0.0.0") {
      const addresses = Object.values(networkInterfaces())
        .flat()
        .filter((each) => each?.family === "IPv4" && !each.internal)
        .map(
          (each) => `http://${each?.address ?? ""}:${new URL(server.url).port}`
        );

      log.info(
        `From other machines, use one of these as --url (or TERRARIUM_URL):\n${addresses.join("\n")}`
      );
    }

    outro("Ctrl+C to stop");
  } else {
    console.log(
      JSON.stringify({
        control: server.url,
        plc: server.terrarium.plcUrl,
        jetstream: server.terrarium.jetstreamUrl,
        local: { plc: server.plcUrl, jetstream: server.jetstreamUrl },
        proxy: server.proxy.url,
        dir: options.dir,
        accounts
      })
    );
  }

  const stop = async (): Promise<void> => {
    await server.close();
    process.exit(0);
  };

  process.once("SIGINT", () => void stop());
  process.once("SIGTERM", () => void stop());
};

const result = parse(app, {
  argv: process.argv.slice(2),
  envs: [{ name: "process", value: process.env }]
});

if (!result.ok) {
  console.error(printErrors(result));
  process.exitCode = 1;
} else if (result.method === "help") {
  console.log(printHelp(result));
} else if (result.method === "version") {
  console.log(printVersion(result));
} else {
  switch (result.route) {
    case "/": {
      console.log(printHelp({ ...result, method: "help" }));
      break;
    }
    case "/start": {
      await start(result.model);
      break;
    }
    case "/run": {
      const {
        command: line,
        url: running,
        unowned,
        proxy,
        timeout
      } = result.model;
      const settings = await configure(result.model);

      // Whatever the config loaded may hold the process open, for as long as a CI job may take.
      process.exit(
        await run({
          ...settings,
          command: line,
          url: running,
          givenPort: result.model.port,
          timeout,
          proxy,
          ...(unowned !== undefined && { unowned })
        })
      );
      break;
    }
    case "/accounts": {
      await call(result.model.url, "/accounts");
      break;
    }
    case "/accounts/create": {
      const { url: base, ...account } = result.model;

      await call(base, "/accounts", {
        method: "POST",
        body: JSON.stringify(account)
      });
      break;
    }
    case "/reference-pdses": {
      await call(result.model.url, "/reference-pdses");
      break;
    }
    case "/reference-pdses/start": {
      const { url: base, name: pds } = result.model;

      await call(base, "/reference-pdses", {
        method: "POST",
        body: JSON.stringify(pds === undefined ? {} : { name: pds })
      });
      break;
    }
    case "/seed": {
      const { url: base, name: account, file } = result.model;

      await call(base, `/accounts/${account}/records`, {
        method: "POST",
        body:
          file === "-"
            ? await text(process.stdin)
            : await readFile(file, "utf8")
      });
      break;
    }
    case "/lexicons": {
      const { url: base, name: account, path } = result.model;
      // A directory holds lexicons as their repos do, one to a file, nested by NSID.
      const files = (await stat(path)).isDirectory()
        ? (await readdir(path, { recursive: true }))
            .filter((file) => file.endsWith(".json"))
            .map((file) => join(path, file))
        : [path];
      const lexicons = await Promise.all(
        files.map(async (file): Promise<unknown> =>
          JSON.parse(await readFile(file, "utf8"))
        )
      );

      await call(base, `/accounts/${account}/lexicons`, {
        method: "POST",
        body: JSON.stringify(lexicons)
      });
      break;
    }
    case "/groups": {
      await call(result.model.url, "/groups");
      break;
    }
    case "/groups/create": {
      const { url: base, policy, ...group } = result.model;

      await call(base, "/groups", {
        method: "POST",
        body: JSON.stringify({
          ...group,
          ...(policy !== undefined && { joinPolicy: policy })
        })
      });
      break;
    }
    case "/groups/invite":
    case "/groups/confirm": {
      const { url: base, group, account } = result.model;

      const action = result.route === "/groups/invite" ? "invite" : "confirm";

      await call(base, `/groups/${group}/${action}`, {
        method: "POST",
        body: JSON.stringify({ account })
      });
      break;
    }
    case "/groups/join": {
      const { url: base, group, account, invite } = result.model;

      await call(base, `/groups/${group}/join`, {
        method: "POST",
        body: JSON.stringify({ account, invite })
      });
      break;
    }
    case "/groups/seed": {
      const { url: base, group, file } = result.model;

      await call(base, `/groups/${group}/records`, {
        method: "POST",
        body:
          file === "-"
            ? await text(process.stdin)
            : await readFile(file, "utf8")
      });
      break;
    }
    case "/groups/admit": {
      const { url: base, group, account, roles } = result.model;

      await call(base, `/groups/${group}/admit`, {
        method: "POST",
        body: JSON.stringify({
          account,
          ...(roles !== undefined && { roles: roles.split(",") })
        })
      });
      break;
    }
    case "/jetstream": {
      await call(result.model.url, "/jetstream");
      break;
    }
    case "/jetstream/pause":
    case "/jetstream/resume": {
      await call(result.model.url, result.route, { method: "POST" });
      break;
    }
    case "/jetstream/ignore":
    case "/jetstream/heed": {
      await call(result.model.url, `${result.route}/${result.model.name}`, {
        method: "POST"
      });
      break;
    }
    case "/apps": {
      await call(result.model.url, "/apps");
      break;
    }
    case "/apps/add": {
      const { url: base, host: appHost, address } = result.model;

      await call(base, "/apps", {
        method: "POST",
        body: JSON.stringify({ host: appHost, url: address })
      });
      break;
    }
    case "/apps/remove": {
      await call(result.model.url, `/apps/${result.model.host}`, {
        method: "DELETE"
      });
      break;
    }
    case "/browser": {
      const { url: control, chrome, profile, page } = result.model;

      try {
        console.log(
          JSON.stringify(await openBrowser({ control, chrome, profile, page }))
        );
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
      break;
    }
    case "/events": {
      const { url: base, json: asJson, ...filters } = result.model;

      await call(
        base,
        `/events${eventQuery({ ...filters, format: asJson ? undefined : "text" })}`
      );
      break;
    }
    case "/events/summary": {
      const { url: base, json: asJson, ...filters } = result.model;

      await call(
        base,
        `/events/summary${eventQuery({ ...filters, format: asJson ? undefined : "text" })}`
      );
      break;
    }
    case "/events/show": {
      await call(
        result.model.url,
        `/events/${encodeURIComponent(result.model.seq)}`
      );
      break;
    }
    case "/events/mark": {
      await call(result.model.url, "/events/marks", {
        method: "POST",
        body: JSON.stringify({ label: result.model.label })
      });
      break;
    }
    case "/mcp": {
      // Only imported here: the MCP SDK is an optional peer, installed by whoever serves an agent.
      const served = await import("./mcp").catch((error: unknown) => {
        if (String(error).includes("@modelcontextprotocol/server")) {
          console.error(
            "terrarium mcp needs @modelcontextprotocol/server: install it beside @saeris/terrarium, such as with `npm install --save-dev @modelcontextprotocol/server`."
          );
          process.exitCode = 1;

          return undefined;
        }

        throw error;
      });

      await served?.serveMcp(result.model.url);
      break;
    }
    case "/health": {
      await call(result.model.url, "/health");
      break;
    }
    default: {
      // The router only parses to the routes above.
      result satisfies never;
    }
  }
}
