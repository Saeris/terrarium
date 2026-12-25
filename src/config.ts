import { readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import * as v from "valibot";
import type { Plugin, PluginOption } from "vite";
import type { Unowned } from "./hosts";
import { inert } from "./inert";
import type { ServerOptions } from "./server";
import type { Invitation, InviteOptions, Share } from "./share";
import type {
  Account,
  EngineName,
  Group,
  LexiconDocument,
  NewGroup,
  SeedRecord
} from "./terrarium";

/**
 * What a project says about its sandbox: the accounts it needs, what's in them, and where it runs. Written as the Vite plugin's options (`@saeris/terrarium/vite`) in `vite.config.ts`, where `vite dev` and the CLI's `start` and `run` all read it.
 */

export const PLUGIN_NAME = "terrarium";

export interface AccountConfig {
  /** `<name>.test` by default. Used when the account is made: one that's already there keeps the handle it has. */
  readonly handle?: string;
  readonly password?: string;
  /** Its PDS: `"cirrus"` (the default) or `"reference"`, the reference PDS (`@atproto/pds`, which must be installed). Used when the account is made. */
  readonly engine?: EngineName;
  /** Which reference PDS it's on, such as one of `referencePdses`: `reference` when left out. Naming one puts it on the reference engine. Used when the account is made. */
  readonly pds?: string;
  /**
   * Written to its repo, as the account, every time the sandbox starts, so the config is what's there: a record whose rkey is already there is replaced. Each needs an rkey, since one without would be added again every time. A function is given the account, for records that name it, such as an at:// URI with its DID.
   */
  readonly records?:
    | readonly SeedRecord[]
    | ((
        account: Account
      ) => readonly SeedRecord[] | Promise<readonly SeedRecord[]>);
  /** Lexicons it publishes, as the network finds them, every time the sandbox starts: what a PDS looks a space type up by when an app asks for it. Each replaces the one with its NSID. */
  readonly lexicons?: readonly LexiconDocument[];
}

/** A group, as `createGroup` takes it, but for its name: its founder, join policy, roles and members, used when the group is made; and its records. */
export interface GroupConfig extends Omit<NewGroup, "name"> {
  /**
   * Written to its public repo, as its founder's app writes them as the group, every time the sandbox starts, so the config is what's there: a record whose rkey is already there is replaced. Each needs an rkey, as an account's records do. A function is given the group, for records that name it.
   */
  readonly records?:
    | readonly SeedRecord[]
    | ((
        group: Group
      ) => readonly SeedRecord[] | Promise<readonly SeedRecord[]>);
}

export interface TerrariumConfig extends ServerOptions {
  /** Accounts by name, made if they aren't there yet. */
  readonly accounts?: Readonly<Record<string, AccountConfig>>;
  /** Reference PDSes by name, started with no accounts on them if they aren't there yet, beside the accounts: one an app's sign-up flow can be pointed at, say. One an account names is started anyway. */
  readonly referencePdses?: readonly string[];
  /** Groups by name, made on the sandbox's group host (`groupHost`) if they aren't there yet, once the accounts are. One that's already there is left as it is. */
  readonly groups?: Readonly<Record<string, GroupConfig>>;
  /** What the dev server's requests to addresses the sandbox doesn't own do: `"network"` (the default) or `"refuse"`. Only its own: the sandbox's proxy, which browsers use, still sends them on, unless `terrarium run` started the sandbox, whose proxy then does as its command does. */
  readonly unowned?: Unowned;
  /**
   * Where the dev server goes inside the sandbox, such as `myapp.internal`, as `terrarium apps add` puts an app in: once it's listening, every PDS reaches it there, as an OAuth client's metadata has to be reached, and so does every browser on the sandbox's proxy. A browser outside the sandbox still opens it at the dev server's own address, where the redirects of signing in are translated. At the address it listens on, so a sandbox on another machine reaches it only through `terrarium apps add` with this machine's LAN address. Taken out again when the dev server closes.
   */
  readonly app?: string;
  /**
   * Share the dev server with someone on another device as soon as it's listening, through a cloudflared quick tunnel for each of its addresses, behind an invitation link and your approval: `true`, or how. Whoever you let in reaches the whole sandbox, every account in it, and the project's source through the dev server. The plugin only: `terrarium start` ignores it, and so does the dev server a Vitest global setup starts (`@saeris/terrarium/vitest/setup`). Where `CI` is set it shares nothing either, and says so: `api.share.start()` does there.
   */
  readonly share?: boolean | ShareConfig;
}

/** How the dev server is shared. */
export interface ShareConfig {
  /** Whether someone who opens an invitation waits for you to admit them, as they do unless this is false. */
  readonly approval?: boolean;
  /** How long someone you let in stays in, in milliseconds: 8 hours unless said. */
  readonly sessionExpiresIn?: number;
  /** How long each invitation can be redeemed for, in milliseconds, and how many times: while the share is open, by anyone, unless said, since nobody gets in without your approval; or once, for 10 minutes, with `approval: false`. */
  readonly invite?: InviteOptions;
  /** The cloudflared to run: its path, or a command that runs it, as `[file, ...arguments]`. Found on `PATH` unless given; never downloaded. */
  readonly cloudflared?: string | readonly [string, ...string[]];
}

/** Starting and stopping a share of the dev server while it runs, as the plugin's `api.share`. */
export interface Sharing {
  /** The share open now, if one is. */
  readonly current: Share | undefined;
  /** Share the dev server, once it's listening, and print an invitation to it. Settled once its address works, which can take minutes: until then `current` is there to close, but invites nobody. */
  start(config?: ShareConfig): Promise<Share>;
  /** Make every invitation still out no good, turn away everyone waiting, and print a new one: for a link that's got to someone it shouldn't have. Whoever was let in stays. Throws while the share's address doesn't work yet. */
  replaceInvitation(): Invitation;
  /** Close the share open now, if one is. */
  stop(): Promise<void>;
}

export type TerrariumPlugin = Plugin<{
  readonly options: TerrariumConfig;
  /** Once a dev server that's listening has gone inside the sandbox at `app`, or has failed to, which it says in its log. */
  readonly entered: () => Promise<void>;
  /** Where the control API of the dev server's sandbox is, once there is one: started on a free port, or found running, it isn't always where the options say. */
  readonly control: () => Promise<string | undefined>;
  readonly share: Sharing;
}>;

export const accountSchema = v.object({
  name: v.string(),
  did: v.string(),
  handle: v.string(),
  engine: v.optional(v.picklist(["cirrus", "reference"]), "cirrus"),
  pds: v.exactOptional(v.string()),
  endpoint: v.string(),
  local: v.exactOptional(v.string()),
  password: v.string()
});

const groupSchema = v.object({
  name: v.string(),
  did: v.string(),
  handle: v.string(),
  endpoint: v.string(),
  local: v.exactOptional(v.string()),
  founder: v.string()
});

const call = async (
  url: string,
  path: string,
  body?: unknown
): Promise<Response> =>
  fetch(`${url}${path}`, {
    ...(body !== undefined && {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    })
  });

/** The config's reference PDSes on the sandbox at `url`: started at once, in the config's order, which is the order the sandbox lists them in and gives them ports by. Those already there are left as they are. */
const referencePdsesOn = async (
  url: string,
  names: readonly string[]
): Promise<void> => {
  if (names.length === 0) {
    return;
  }

  const started = await call(
    url,
    "/reference-pdses",
    names.map((name) => ({ name }))
  );

  if (!started.ok) {
    throw new Error(
      `Terrarium couldn't start the reference PDS${names.length > 1 ? "es" : ""} ${names.join(", ")}: ${inert(await started.text())}`
    );
  }
};

/** The config's accounts, as the sandbox at `url` has them: each found, or made if it's missing. Those missing are made at once, asked for in the config's order, which is the order the sandbox lists them in and gives them ports by, as it would one after another. */
const accountsOn = async (
  url: string,
  accounts: ReadonlyArray<readonly [string, AccountConfig]>
): Promise<Account[]> => {
  const found = await Promise.all(
    accounts.map(async ([name]) => {
      const response = await call(url, `/accounts/${name}`);

      return response.ok
        ? v.parse(accountSchema, await response.json())
        : undefined;
    })
  );
  const missing = accounts.filter((_, at) => found[at] === undefined);
  const made =
    missing.length === 0
      ? undefined
      : await call(
          url,
          "/accounts",
          missing.map(([name, { records: _, lexicons: __, ...account }]) => ({
            name,
            ...account
          }))
        );

  if (made && !made.ok) {
    throw new Error(
      `Terrarium couldn't make ${missing.map(([name]) => name).join(", ")}: ${inert(await made.text())}`
    );
  }

  const madeNow = made
    ? v.parse(v.array(accountSchema), await made.json())
    : [];

  return accounts.flatMap(([name], at) => {
    const account =
      found[at] ?? madeNow.find((candidate) => candidate.name === name);

    return account === undefined ? [] : [account];
  });
};

/** The records each needs an rkey for: written every time the sandbox starts, replacing the ones already there by rkey, so one without would be added again each time. */
const keyed = (owner: string, seed: readonly SeedRecord[]): void => {
  const unkeyed = seed.find(({ rkey }) => rkey === undefined);

  if (unkeyed) {
    throw new Error(
      `${owner}'s ${unkeyed.collection} record has no rkey. The config's records are written every time the sandbox starts, replacing the ones already there by rkey, so one without would be added again each time.`
    );
  }
};

/** One of the config's accounts' records, written to its repo. */
const writeRecords = async (
  url: string,
  ready: Account,
  records: NonNullable<AccountConfig["records"]>
): Promise<void> => {
  const { name } = ready;
  const seed = typeof records === "function" ? await records(ready) : records;

  keyed(name, seed);

  if (seed.length > 0) {
    const seeded = await call(url, `/accounts/${name}/records`, seed);

    if (!seeded.ok) {
      throw new Error(
        `Terrarium refused ${name}'s records: ${inert(await seeded.text())}`
      );
    }
  }
};

/** One of the config's groups' records, written to its public repo. */
const writeGroupRecords = async (
  url: string,
  name: string,
  records: NonNullable<GroupConfig["records"]>
): Promise<void> => {
  const group = async (): Promise<Group> => {
    const found = await call(url, `/groups/${name}`);

    if (!found.ok) {
      throw new Error(
        `There's no group called ${name}: ${inert(await found.text())}`
      );
    }

    return v.parse(groupSchema, await found.json());
  };
  const seed =
    typeof records === "function" ? await records(await group()) : records;

  keyed(name, seed);

  if (seed.length > 0) {
    const seeded = await call(url, `/groups/${name}/records`, seed);

    if (!seeded.ok) {
      throw new Error(
        `Terrarium refused ${name}'s records: ${inert(await seeded.text())}`
      );
    }
  }
};

/** One of the config's accounts' lexicons, published from it. */
const publishLexicons = async (
  url: string,
  name: string,
  lexicons: readonly LexiconDocument[]
): Promise<void> => {
  if (lexicons.length > 0) {
    const published = await call(url, `/accounts/${name}/lexicons`, lexicons);

    if (!published.ok) {
      throw new Error(
        `Terrarium refused ${name}'s lexicons: ${inert(await published.text())}`
      );
    }
  }
};

/** The config's groups on the sandbox at `url`, those missing made at once, asked for in the config's order, which is the order the sandbox lists them in. */
const makeGroups = async (
  url: string,
  groups: ReadonlyArray<readonly [string, GroupConfig]>
): Promise<void> => {
  const there = await Promise.all(
    groups.map(async ([name]) => (await call(url, `/groups/${name}`)).ok)
  );
  const missing = groups.filter((_, at) => there[at] !== true);

  if (missing.length === 0) {
    return;
  }

  const made = await call(
    url,
    "/groups",
    missing.map(([name, { records: _, ...group }]) => ({ name, ...group }))
  );

  if (!made.ok) {
    throw new Error(
      `Terrarium couldn't make the group${missing.length > 1 ? "s" : ""} ${missing.map(([name]) => name).join(", ")}: ${inert(await made.text())}`
    );
  }
};

/** The config's reference PDSes on the sandbox at `url`, each started if it isn't, and its accounts, each made if it's missing, then given its records and lexicons. Then its groups, each made if it's missing. */
export const provision = async (
  url: string,
  accounts: TerrariumConfig["accounts"] = {},
  groups: TerrariumConfig["groups"] = {},
  referencePdses: TerrariumConfig["referencePdses"] = []
): Promise<Account[]> => {
  const configs = Object.entries(accounts);

  // Before the accounts, not beside them, so which takes which port doesn't depend on which request arrives first: a reference PDS is given the next of the PDS ports as it's first asked for, as a Cirrus account is. With a state directory, everything starts together when the sandbox starts again.
  await referencePdsesOn(url, referencePdses);

  const provisioned = await accountsOn(url, configs);

  // Each into a repo of its own, so all at once.
  await Promise.all(
    provisioned.map(async (ready, at) =>
      writeRecords(url, ready, configs[at]?.[1].records ?? [])
    )
  );

  for (const [at, { name }] of provisioned.entries()) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- in the config's order, one after another: a domain's lexicons are one account's, and which account that is mustn't depend on which got there first.
    await publishLexicons(url, name, configs[at]?.[1].lexicons ?? []);
  }

  // Only once every account is there, since a group is made as its founder and joined by its members.
  await makeGroups(url, Object.entries(groups));
  // Each into a repo of its own, so all at once.
  await Promise.all(
    Object.entries(groups).map(async ([name, { records = [] }]) =>
      writeGroupRecords(url, name, records)
    )
  );

  return provisioned;
};

/** A Vite config's plugins, in order, with their nesting and promises undone. */
const flatten = async (options: readonly PluginOption[]): Promise<Plugin[]> => {
  const each = await Promise.all(
    options.map(async (pending): Promise<Plugin[]> => {
      const option = await pending;

      if (Array.isArray(option)) {
        return flatten(option);
      }

      return option ? [option] : [];
    })
  );

  return each.flat();
};

/**
 * The Terrarium plugin's options in a Vite config: the file given, or the one Vite would find in `root`. Undefined when there's no config, or no Terrarium in it. A relative `dir` is the config's directory's, as it is for `vite dev`.
 */
export const loadConfig = async (
  file?: string,
  root = process.cwd()
): Promise<TerrariumConfig | undefined> => {
  // Vite is needed only to read a Vite config: without one, it may not be installed at all.
  if (
    file === undefined &&
    !readdirSync(root).some((name) => /^vite\.config\.[cm]?[jt]s$/u.test(name))
  ) {
    return undefined;
  }

  const { loadConfigFromFile } = await import("vite");
  const loaded = await loadConfigFromFile(
    { command: "serve", mode: "development" },
    file,
    root,
    "silent"
  );
  const plugin = (await flatten(loaded?.config.plugins ?? [])).find(
    (candidate): candidate is TerrariumPlugin => candidate.name === PLUGIN_NAME
  );

  if (!loaded || !plugin?.api) {
    return undefined;
  }

  const { options } = plugin.api;

  return {
    ...options,
    ...(options.dir !== undefined && {
      dir: resolve(dirname(loaded.path), options.dir)
    })
  };
};
