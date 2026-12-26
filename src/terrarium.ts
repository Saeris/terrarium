import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
// Not the globals, which a test's fake timers take the place of in this process.
import { setTimeout } from "node:timers";
import { setTimeout as sleep } from "node:timers/promises";
import {
  defs,
  deriveDidFromGenesisOp,
  normalizeOp,
  signOperation
} from "@atcute/did-plc";
import * as v from "valibot";
import { actsHere, isBrowsers, isOwnPage } from "./acts-here";
import { control } from "./control";
import { startCirrus } from "./engines/cirrus";
import {
  createEventLog,
  observe,
  openLogs,
  reporter,
  workerdLogs,
  type EventLog,
  type NewEvent,
  type Reporter,
  type TerrariumEvent,
  type Trace
} from "./events";
import { checked, openStateDirectory, readJson, replaceFile } from "./files";
import atgrpLexicons from "./engines/atgrp-lexicons.json" with { type: "json" };
import type { GroupHostEngine } from "./engines/group-host";
import {
  DEFAULT_GROUP_HOST,
  groupHostNames,
  type GroupHostNames
} from "./engines/group-host-names";
import type { GroupHostWorker } from "./engines/group-host-worker";
import {
  admit as admitToGroup,
  invite as inviteToGroup,
  confirm,
  createGroup as createOnHost,
  groupSession,
  requestJoin,
  type GroupHostClient,
  type GroupRole,
  type JoinPolicy
} from "./groups";
import { become, type Living } from "./engines/life";
import { RETRY_MS, seconds, START_MS, within } from "./engines/ready";
import { inert } from "./inert";
import type { startReference } from "./engines/reference";
import {
  DEFAULT_REFERENCE_PDS,
  REFERENCE_HOST,
  referencePdsNames
} from "./engines/reference-names";
import { isRefusedPort, onNamedPort, onOwnPort } from "./free-port";
import {
  APPVIEW_HOSTS,
  CDN_HOST,
  dohAnswer,
  dohHandle,
  dohLexicon,
  isSandboxHost,
  isWellKnownDid,
  JETSTREAM_HOSTS,
  JETSTREAM_URL,
  lexiconAuthority,
  PDS_DOMAIN,
  PLC_HOST,
  SLINGSHOT_HOSTS
} from "./hosts";
import { appview, type Profile } from "./appview";
import { cdn } from "./cdn";
import { slingshot } from "./slingshot";
import { accountIn } from "./account";
import { createJetstream, seqOf, type Jetstream } from "./jetstream";
import {
  accept,
  SUBSCRIBE,
  type JetstreamConnection
} from "./jetstream-socket";
import { refusal, SUBSCRIBE_EVENTS } from "./jetstream-v2";
import { lockDirectory } from "./lock";
import { kemKeyFrom, keyFrom, newKemKey, newKey } from "./keys";
import { once, undoing } from "./lifetime";
import { createPlc, type PlcIdentity } from "./plc";
import type { Listening } from "./serve";
import { together } from "./together";

/**
 * The sandbox: a PLC directory, one Cirrus PDS per account, and a Jetstream fed by their firehoses, answering at the addresses the network uses. `plc.directory` is its PLC directory, Bluesky's Jetstream hosts are its Jetstream, and each account's DID document names its PDS at `https://<name>.terrarium.test`. A client under test keeps its real configuration; an interceptor (`./msw`, `./playwright`, or Miniflare's outbound service) hands `fetch` whatever `owns` says is Terrarium's.
 *
 * Accounts are made on demand (`createAccount`), each a real did:plc on its own PDS, and seeded with records (`seed`). With a directory, all of it survives a restart: same DIDs, same keys, same records, and Jetstream's history.
 */

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORTS = { plc: 2582, jetstream: 2584, pds: 2600 } as const;

/** The part of a WebSocket a client uses, as browsers and Node have it. What `connect` gives in place of one. */
export interface SocketLike {
  onopen: (() => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  onerror: (() => void) | null;
  send(data: string): void;
  close(): void;
}

/** Test accounts have a known password unless asked otherwise: this is a sandbox, and whatever drives it needs to sign in. */
export const DEFAULT_PASSWORD = "password";

const nameSchema = v.pipe(
  v.string(),
  v.regex(
    /^[a-z][a-z0-9-]{0,29}$/u,
    "An account name is lowercase letters, digits and dashes, starting with a letter."
  )
);

/** An atproto handle: a domain name, as the spec allows it. Lowercased, since handles compare without case. */
const handleSchema = v.pipe(
  v.string(),
  v.maxLength(253),
  v.regex(
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu,
    "A handle is a domain name, such as alice.test or example.dev."
  ),
  v.toLowerCase()
);

/** Which PDS an account is on: its own Cirrus, or a reference PDS every account on it shares. */
export type EngineName = "cirrus" | "reference";

const cirrusAccountSchema = v.object({
  name: nameSchema,
  did: v.string(),
  handle: v.string(),
  /** The PDS's origin, as the DID document names it. */
  endpoint: v.string(),
  /** The port the PDS also answers on when the sandbox runs as a server. */
  port: v.number(),
  password: v.string(),
  /** Left out by a Terrarium from before the reference PDS. */
  engine: v.optional(v.literal("cirrus")),
  /** The repo's signing key, hex: Cirrus's `SIGNING_KEY`. */
  signingKey: v.string(),
  /** The key that controls the DID at the PLC directory, hex. Terrarium holds it, so it can move an account or change its handle. */
  rotationKey: v.string(),
  /** The `#atproto_kem` key, hex: Cirrus's `SPACES_KEM_KEY`, which syncers verify the account's spaces against. An account made before spaces gets one when the sandbox starts. */
  kemKey: v.optional(v.string())
});

/** An account on the reference PDS, which holds its keys itself, as bsky.social does. */
const referenceAccountSchema = v.object({
  name: nameSchema,
  did: v.string(),
  handle: v.string(),
  endpoint: v.string(),
  port: v.number(),
  password: v.string(),
  engine: v.literal("reference")
});

const storedAccountSchema = v.union([
  referenceAccountSchema,
  cirrusAccountSchema
]);

/** What a reference PDS keeps secret, and the port it listens on, so a restart keeps every account on it. */
const referenceSchema = v.object({
  jwtSecret: v.string(),
  adminPassword: v.string(),
  rotationKey: v.string(),
  port: v.number()
});

/** The state file's version: identities made by an earlier one name other addresses, so they're started afresh rather than migrated. */
const VERSION = 2;

/** A group, as the sandbox remembers it: the name a test gave it and who founded it. Where it is and its handle are its DID document's to say, as a move changes them; the host keeps everything else, in its own data under the state directory. */
const storedGroupSchema = v.object({
  name: nameSchema,
  did: v.string(),
  /** The handle it was made with. */
  handle: v.string(),
  /** The account that started it. */
  founder: v.string(),
  /** The name of the host it was made on: `groups` when left out, as a Terrarium with one host kept it. */
  host: v.optional(v.string())
});

const stateSchema = v.object({
  version: v.literal(VERSION),
  accounts: v.array(storedAccountSchema),
  /** The reference PDS as a Terrarium with only one kept it: read as the one in `references` called `reference` when an account is on it, and otherwise taken up there when it's next started. */
  reference: v.optional(referenceSchema),
  /** Each reference PDS, by name, in the order they were first asked for: all started with the sandbox. An account on one is at its host, which its `endpoint` names. */
  references: v.optional(v.record(v.string(), referenceSchema)),
  /** Which DID publishes each domain's lexicons, as its `_lexicon` TXT record would say. */
  lexicons: v.optional(v.record(v.string(), v.string())),
  groups: v.optional(v.array(storedGroupSchema))
});

/** A state file from an earlier version. */
const olderSchema = v.object({
  version: v.pipe(v.number(), v.ltValue(VERSION))
});

/** The collection a lexicon is published in, one record per lexicon with its NSID as the rkey. */
const LEXICON_COLLECTION = "com.atproto.lexicon.schema";

/** A lexicon document, checked as far as the sandbox needs: its NSID says where it's published. */
const lexiconSchema = v.looseObject({
  lexicon: v.literal(1),
  id: v.pipe(
    v.string(),
    v.regex(
      /^[a-z](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+\.[a-z][a-z0-9]*$/iu,
      "A lexicon's id is an NSID, such as com.example.room."
    )
  ),
  defs: v.record(v.string(), v.unknown())
});

type State = v.InferOutput<typeof stateSchema>;
type StoredAccount = v.InferOutput<typeof storedAccountSchema>;
type CirrusAccount = v.InferOutput<typeof cirrusAccountSchema>;

/** What the sandbox needs of a PDS, whichever implementation runs it. */
interface Engine {
  /** Send a request to the PDS, as if it arrived at its hostname. */
  fetch(request: Request): Promise<Response>;
  /** Open its firehose, which `hear` listens to from before it opens. */
  upgrade(
    url: string,
    hear: (socket: FirehoseSocket) => void
  ): Promise<unknown>;
  /** The `authorization` header that writes to an account's repo, for seeding. */
  authorization(account: StoredAccount): Promise<string>;
  /** Where it really runs: Terrarium's own traffic, which an interceptor in this process must let through. */
  readonly runtime: string;
  /** What the event log calls it: `pds:alice`, `pds:reference`, `host:groups`. */
  readonly component: string;
  /** Settled when its process ends, with how, for one that nothing starts again. */
  readonly died?: Promise<string> | undefined;
  dispose(): Promise<void>;
}

/** An engine at its host, and where it is in its life. */
interface Hosted extends Living {
  readonly engine: Engine;
}

/** A firehose, as both workerd's WebSockets and `ws`'s deliver it. */
interface FirehoseSocket {
  addEventListener(
    type: "message",
    listener: (event: { readonly data: unknown }) => void
  ): void;
  addEventListener(type: "close", listener: () => void): void;
}

/** An account as callers see it: everything needed to use it, nothing that controls it. */
export interface Account {
  readonly name: string;
  readonly did: string;
  readonly handle: string;
  /** Which PDS it's on. */
  readonly engine: EngineName;
  /** The name of the reference PDS it's on, for an account on the reference engine: `reference` unless it was made on another. */
  readonly pds?: string;
  /** The PDS's URL, as its DID document names it. */
  readonly endpoint: string;
  /** The same PDS on a local port, when the sandbox runs as a server: for clients nothing intercepts, such as `curl`. */
  readonly local?: string;
  readonly password: string;
}

/** What an app asks for when it signs in as an account over OAuth. */
export interface OAuthSessionOptions {
  /** What the app asks for, as atcute's client metadata takes it: `atproto repo:com.example.note`, or a list such as atcute's `scope` helpers make. */
  readonly scope: string | readonly string[];
}

/** A session as atcute's `new Client({ handler })` takes one, which the end of an `await using` scope signs out: atcute's own `PasswordSession` or `OAuthSession`, typed by what it does, so the sandbox's types need no atcute package installed. */
export interface AccountSession extends AsyncDisposable {
  handle(pathname: string, init: RequestInit): Promise<Response>;
}

/**
 * An account as a sandbox hands it out, whether it's in this process or reached through `sandboxAt` from `@saeris/terrarium/atcute`: its data, and `handler`. `handler` isn't one of its enumerable properties, so the account is still equal to its data, and copied and serialised as that alone: in JSON, by a structured clone, through Vitest's `provide`. What the control API's `GET /accounts/:name` answers is that data alone.
 */
export interface InProcessAccount extends Account {
  /**
   * Signed in as the account, for `new Client({ handler })`: with its password, as `passwordSession` from `@saeris/terrarium/atcute` does, or, given a `scope`, as an app over OAuth that the account's PDS granted that scope, as `oauthSession` does. Loads the atcute package it needs when it's called. A session made inline and never let go holds nothing open; the end of an `await using` scope signs it out.
   *
   *     const rpc = new Client({ handler: await alice.handler() });
   *     const app = new Client({ handler: await alice.handler({ scope: "atproto repo:com.example.note" }) });
   */
  handler(options?: OAuthSessionOptions): Promise<AccountSession>;
}

export interface TerrariumOptions {
  /** Where to keep accounts, the PLC log and each PDS's data. In memory when left out. */
  readonly dir?: string;
  /** The host the local ports are on, when listening. */
  readonly host?: string;
  readonly ports?: {
    readonly plc: number;
    readonly jetstream: number;
    /** The first PDS's, and each other's the next one up; or 0 for any free one each, found again every time the sandbox starts. */
    readonly pds: number;
  };
  /** Have each PDS answer on its own port too, for clients outside this process that nothing intercepts. */
  readonly listen?: boolean;
  /** A group host, for Atmosphere Groups: how to start it. Or several, each with a `name` of its own, sharing the sandbox's PLC directory, PDSes and Jetstream. Without one, there are no groups. */
  readonly groupHost?: GroupHostConfig | readonly GroupHostConfig[] | undefined;
}

/** What every group host takes: its name, its console, and the ports it and its console answer on. */
interface GroupHostBase {
  /** Its name, which its addresses are made from: `guilds` is at `https://guilds.terrarium.test` (its DID `did:web:guilds.terrarium.test`), its groups' handles are under `.guilds.test`, and its console is at `https://guilds.internal`. `groups` when left out. Lowercase letters, digits and dashes, and not an account's name, since an account's PDS is at `https://<name>.terrarium.test` too. */
  readonly name?: string | undefined;
  /** The command that starts its console (`["node", "<group-host>/web/build"]`), where a member approves an app's sign-in as a group, at `https://groups.internal` (`https://<name>.internal`). Without it, apps can't sign in as a group. */
  readonly console?: readonly string[] | undefined;
  /** Variables for `command` and `console`, such as a database's address or a secret of the host's: `{ DATABASE_URL: process.env.DATABASE_URL }`. Neither is handed this process's environment, where a CI job's secrets are, beyond what any program needs to run. They can change the settings Terrarium chooses, such as `INVITE_REQUIRED`, but not where the host is or what it reaches. A Worker has `vars` of its own. */
  readonly env?: Readonly<Record<string, string>> | undefined;
  /** Path prefixes of the host's own, such as `["/experimental/"]`, that its deployment's proxy sends it beside the reference host's `/xrpc/`, `/oauth/`, `/.well-known/` and `/img/`. With a console running, a request at the host's address for any other path is sent to the console, as a deployment's proxy sends it; with none, the host gets every path anyway. Each is an absolute path, matched by whole segments: `/experimental` takes `/experimental/inboxes`, not `/experimentally`. */
  readonly paths?: readonly string[] | undefined;
  /** The port the host listens on, at `127.0.0.1`. A free one when left out. */
  readonly port?: number | undefined;
  /** The port its console listens on. A free one when left out. */
  readonly consolePort?: number | undefined;
}

/**
 * How to start the sandbox's group host, at `https://groups.terrarium.test` unless it's given another `name`: a command, or a Worker. Terrarium gives it its configuration, named as Bluesky's reference host names it, a way into the sandbox and nowhere else, and its groups' handles under `groups.test`.
 *
 * A command, such as the reference host (`bluesky-social/group-host`), a Rust server Terrarium can't ship, so it's yours, built as the README says, and sends its requests through a proxy Terrarium starts. A Worker is its bundle and bindings, run under Miniflare as each Cirrus account is.
 */
export type GroupHostConfig =
  | (GroupHostBase & {
      /** Which group host: `"reference"`, Bluesky's. */
      readonly engine?: "reference" | undefined;
      /** The command that starts it, and its arguments, such as `["wsl", "-e", "/home/me/group-host/target/release/terrarium-group-host"]`. */
      readonly command: readonly string[];
      readonly worker?: undefined;
      /** The port of the proxy that hands the host's requests to the sandbox, on this machine (on the WSL network's address when the host runs in WSL). A free one when left out. */
      readonly proxyPort?: number | undefined;
    })
  | (GroupHostBase & {
      /** The host as a Worker: its built bundle and the bindings it needs. */
      readonly worker: GroupHostWorker;
      readonly command?: undefined;
    });

export interface NewGroup {
  /** Short name for the group: `club` makes `club.groups.test`. Lowercase letters, digits and dashes. */
  readonly name: string;
  /** The account that starts it, which becomes its first admin. */
  readonly founder: string;
  /** The name of the group host to start it on, in a sandbox with more than one: `guilds` makes it `club.guilds.test`. The first host when left out. */
  readonly host?: string | undefined;
  /** What the group calls itself. Its name when left out. */
  readonly displayName?: string | undefined;
  readonly description?: string | undefined;
  /** How someone gets in: `open`, `approval` (the host's default) or `invite`. */
  readonly joinPolicy?: JoinPolicy | undefined;
  /** Roles to make, or change: `admin` and `member` are there already. */
  readonly roles?: readonly GroupRole[] | undefined;
  /** Accounts to let in, by name, each with its roles (`member` is always one). Their memberships only, which the group writes: each one's confirmation is its app's to write, or `confirmMembership`'s. */
  readonly members?: Readonly<Record<string, readonly string[]>> | undefined;
}

/** A group as callers see it. */
export interface Group {
  readonly name: string;
  readonly did: string;
  readonly handle: string;
  /** Its host, as its DID document names its PDS. */
  readonly endpoint: string;
  /** The same host on a local port, when the sandbox runs as a server: for clients nothing intercepts, such as `curl`, on the sandbox's own machine, since a group host listens at `127.0.0.1` alone. */
  readonly local?: string;
  /** The account that started it. */
  readonly founder: string;
}

export interface NewAccount {
  /** Short name for the account: `alice` makes `alice.test`, on `https://alice.terrarium.test`. */
  readonly name: string;
  /**
   * Its handle, `<name>.test` by default. A real domain works too, such as `example.dev` for an app that looks its main account up by handle: inside the sandbox, that handle's `/.well-known/atproto-did` and its DNS-over-HTTPS lookup are answered with the account's DID, as Mock Service Worker answers for a real domain, and nothing else at that domain is touched.
   *
   * Not `example.com`, `example.org`, `example.net` or anything under them: atproto's own resolvers, the reference PDS's among them, refuse to fetch anything there, so a handle at one resolves only by a DNS lookup the sandbox answers, which a test's own process doesn't have.
   */
  readonly handle?: string | undefined;
  readonly password?: string | undefined;
  /**
   * Its PDS: `"cirrus"` (the default), a Cirrus of its own, or `"reference"`, the reference PDS (`@atproto/pds`, which must be installed), shared by every account on it at `https://reference.terrarium.test`, as bsky.social's accounts share theirs. Its handle is `<name>.reference.test` by default, under the domain that PDS vouches for itself, as bsky.social's are under `.bsky.social`.
   */
  readonly engine?: EngineName | undefined;
  /** Which reference PDS it's on, when the sandbox has several: `east` puts it at `https://east.terrarium.test`, with the handle `<name>.east.test` by default, and starts that PDS if it isn't running. `reference` when left out. Naming one puts the account on the reference engine. */
  readonly pds?: string | undefined;
}

/** A reference PDS as callers see it: where it is, and what it vouches for. */
export interface ReferencePds {
  readonly name: string;
  /** Where every account on it is, as their DID documents name it: `https://<name>.terrarium.test`. */
  readonly endpoint: string;
  /** Its own DID, which service auth addressed to it names: `did:web:<name>.terrarium.test`. */
  readonly did: string;
  /** The domain its accounts' handles are under, which it vouches for itself: `<name>.test`. */
  readonly handleDomain: string;
  /** The same PDS on a local port, when the sandbox runs as a server: for clients nothing intercepts, such as `curl`. */
  readonly local?: string;
}

/** A record to put in an account's repo. `$type` defaults to the collection. */
export interface SeedRecord {
  readonly collection: string;
  readonly rkey?: string | undefined;
  readonly record: Readonly<Record<string, unknown>>;
}

export interface Seeded {
  readonly uri: string;
  readonly cid: string;
}

/** A lexicon, as its JSON file has it: `{ lexicon: 1, id, defs }`. Typed as loosely as what comes to hand: a JSON import, where `lexicon` is a number, or a lexicon library's own type, which may be an interface. It's checked when it's published. */
export interface LexiconDocument {
  /** The lexicon language's version, which is 1. */
  readonly lexicon: number;
  /** Its NSID, such as `com.example.room`. */
  readonly id: string;
  readonly revision?: number | undefined;
  readonly description?: string | undefined;
  readonly defs: Readonly<Record<string, unknown>>;
}

/**
 * A sandbox lives from `createTerrarium` to `dispose`, which the end of an `await using` scope calls too. Once disposed it refuses everything it does, with an error saying so, and starts nothing; what only looks something up (`owns`, `internal`, `accounts`, `account`, `groups`, `group`) still answers, as interceptors and proxies ask it of every request, and `events` stays readable.
 */
export interface Terrarium extends AsyncDisposable {
  /** The PLC directory: `https://plc.directory`, as clients already have it. */
  readonly plcUrl: string;
  /** Where to subscribe to Jetstream: one of Bluesky's own addresses, as clients already have it. */
  readonly jetstreamUrl: string;
  /** The local ports, when listening: for clients nothing intercepts. */
  readonly local?: { readonly plc: string; readonly jetstream: string };
  /** Jetstream itself, for subscribing in-process and for switching its faults on and off. */
  readonly jetstream: Jetstream;
  /**
   * The sandbox's event log: every request it routes, each component starting, stopping and what it prints, the PLC directory's operations, each host's firehose and what Jetstream did with it, one compact event each. Drop a mark in to read what happened after it:
   *
   *     terrarium.events.mark("signs in");
   *     // …
   *     await terrarium.events.list({ since: "signs in", failed: true });
   */
  readonly events: EventLog;
  /** Whether a request to this URL is Terrarium's to answer. What an interceptor asks before handing a request over. */
  owns(url: string | URL): boolean;
  /** Whether a request is Terrarium's own traffic, to the processes behind its PDSes, which an interceptor in the same process must let through untouched. Mock Service Worker's lifecycle events still report it, so a test counting its app's requests leaves these out. */
  internal(url: string | URL): boolean;
  /** Every host a server of the sandbox's own or a mounted app answers at now: each PDS, group host, console and app. Not the names they only vouch for, such as accounts' handles, nor the services it stands in for, such as `plc.directory`. */
  hosts(): string[];
  /**
   * Put an app inside the sandbox at a `.test` or `.internal` host (`.internal` for an OAuth client, which atproto's OAuth libraries refuse to be at `.test`), so everything else there can reach it: a PDS fetching its OAuth client metadata or a page following a redirect back to it. Returns how to take it away again, which the end of a `using` scope calls too.
   *
   *     terrarium.mount("app.example.test", (request) => miniflare.dispatchFetch(request));
   */
  mount(
    host: string,
    handler: (request: Request) => Promise<Response>
  ): (() => void) & Disposable;
  /** Any request to any service in the sandbox, routed by its host. Anything else is refused, never sent to the network. It takes what `fetch` takes, so it can be handed as it is to a client that accepts a custom `fetch`, which calls it unbound. `from`, beside the request's options, names what sent it, in the event log. */
  readonly fetch: (
    input: string | URL | Request,
    init?: RequestInit & { readonly from?: string | undefined }
  ) => Promise<Response>;
  /**
   * Nobody signed in, for `new Client({ handler })`: `fetch` at the service `at` names, an account's or a group's `endpoint`, or any address the sandbox answers, such as `https://public.api.bsky.app`. Needs no atcute package.
   *
   *     const anyone = new Client({ handler: terrarium.handler(alice) });
   */
  handler(
    at: { readonly endpoint: string } | string
  ): (pathname: string, init?: RequestInit) => Promise<Response>;
  /** A WebSocket to Jetstream without a socket, for clients that take a `connect` function. */
  connect(url: string): SocketLike;
  /** The sandbox's reference PDSes, in the order they were first started, whether or not any account is on them. One whose process has died isn't among them. */
  referencePdses(): readonly ReferencePds[];
  /** Start a reference PDS, `reference` unless it's given another name, with no accounts on it yet, as an app's sign-up flow finds a hosting provider's: or answer the one running. Its name is lowercase letters, digits and dashes, and not an account's or a group host's, since its host and handle domain are made from it as theirs are. With a state directory, it starts again with the sandbox. */
  startReferencePds(name?: string): Promise<ReferencePds>;
  accounts(): readonly InProcessAccount[];
  account(name: string): InProcessAccount | undefined;
  createAccount(account: NewAccount): Promise<InProcessAccount>;
  /** Write records to an account's repo, as the account. A record whose `rkey` is already there is replaced. */
  seed(name: string, records: readonly SeedRecord[]): Promise<Seeded[]>;
  /** Write records to a group's public repo, as its founder's app writes them as the group: signed in over the host's OAuth for their collections, the founder approving it as they would at the host's console, so the host checks their roles as it checks any app's. A record whose `rkey` is already there is replaced. */
  seedGroup(name: string, records: readonly SeedRecord[]): Promise<Seeded[]>;
  /**
   * Publish lexicons from an account, as the network finds them: each a `com.atproto.lexicon.schema` record in its repo, under the lexicon's NSID, and its domain's `_lexicon` TXT record naming the account's DID, over DNS-over-HTTPS and through a preloaded process's `node:dns`. What a PDS needs of a space type's lexicon to show its title when an app asks for it, and to grant its declared collections to a scope that names none. A lexicon already there is replaced.
   *
   * A domain's lexicons are one account's: `com.example.room` and `com.example.note` are both `example.com`'s, and `com.example.chat.message` is `chat.example.com`'s.
   */
  publishLexicons(
    name: string,
    lexicons: readonly LexiconDocument[]
  ): Promise<Seeded[]>;
  /** The group host's URL, `https://groups.terrarium.test`, when the sandbox has one: the first one's, when it has several. */
  readonly groupHost?: string | undefined;
  groups(): readonly Group[];
  group(name: string): Group | undefined;
  /**
   * Start a group on the group host, as its founder's app would: with service auth from the founder's PDS, and the founder's confirmation in their own repo. Its roles are written as the group, and each of its members asks to join and is admitted with their roles, as their own apps and an admin's would: an invite-only group's are invited first, and redeem it. A member's confirmation is left to their app, as `admit` leaves it: `confirmMembership` writes it.
   */
  createGroup(group: NewGroup): Promise<Group>;
  /** Invite an account to a group, as the group's founder's app does: an invite the group writes in the account's inbox. Answers its URI, for `joinGroup`. */
  invite(
    group: string,
    account: string,
    options?: { readonly message?: string; readonly expiresAt?: Date }
  ): Promise<string>;
  /** Ask to join a group as an account, as its app does: `admitted` at once under an open policy, or with `invite`, the URI `invite` answered, under any; with the account's confirmation written as its app writes it then. Otherwise `pending` until a member admits it. */
  joinGroup(
    group: string,
    account: string,
    invite?: string
  ): Promise<"admitted" | "pending">;
  /** Let an account that asked to join into a group, or change a member's roles, as the group's founder writes it: its membership, which is all the group writes. `member` is always one of its roles. The account's own side, its confirmation, is its app's to write, or `confirmMembership`'s. */
  admit(
    group: string,
    account: string,
    roles?: readonly string[]
  ): Promise<void>;
  /** Write an account's side of its membership of a group, an `org.atgrp.confirmation` in its own repo in the group's members space, as its app does once it's let in. The host lists a member who hasn't as not having accepted. */
  confirmMembership(group: string, account: string): Promise<void>;
  /** Stop every PDS and let go of every port, as the end of an `await using` scope does. Every call gets the same promise: the work is done once. Not something to wait for on Ctrl+C while a Cirrus account is running: Miniflare ends the process itself on SIGINT, SIGTERM and SIGHUP, as the README says under "Without an interceptor". */
  dispose(): Promise<void>;
}

/** The most writes one `applyWrites` takes. */
const BATCH = 200;

/**
 * How many Cirrus PDSes start at once, in this process: half the machine's logical cores, at least two and at most four. Each is a `workerd` of its own, busy compiling Cirrus's bundle and opening its databases as it starts, while this process hashes its password and sets it up.
 *
 * Measured on a 16-thread Windows machine, starting the reference PDS and eight Cirrus accounts: the eight took 2.1 seconds four at a time, and no less eight or sixteen at a time, while the reference PDS starting beside them slowed from 4.4 seconds to 5.3 to 5.7. Two at a time took 2.9. A smaller machine gets fewer, so the rest of what runs on it, such as the app under test, isn't starved.
 */
const STARTING_AT_ONCE = Math.max(
  2,
  Math.min(4, Math.floor(availableParallelism() / 2))
);

/** Run what it's given no more than `limit` at a time; the rest wait for a turn. */
const limited = (limit: number): (<T>(run: () => Promise<T>) => Promise<T>) => {
  let running = 0;
  const waiting: Array<() => void> = [];

  return async (run) => {
    if (running < limit) {
      running += 1;
    } else {
      // Handed its turn by one that finishes, in the order they asked.
      const turn = Promise.withResolvers<undefined>();

      waiting.push(() => {
        turn.resolve(undefined);
      });
      await turn.promise;
    }

    try {
      return await run();
    } finally {
      const next = waiting.shift();

      if (next) {
        next();
      } else {
        running -= 1;
      }
    }
  };
};

/** A Cirrus PDS's turn to start, shared by every sandbox in this process. */
const startingCirrus = limited(STARTING_AT_ONCE);

const appliedSchema = v.object({
  results: v.array(v.object({ uri: v.string(), cid: v.string() }))
});

const listedSchema = v.object({
  cursor: v.optional(v.string()),
  records: v.array(v.object({ uri: v.string() }))
});

/** Which of these collections' records the account already has, as `collection/rkey`, so a seed knows what it replaces. */
const existingKeys = async (
  engine: Pick<Engine, "fetch">,
  account: Pick<StoredAccount, "endpoint" | "did">,
  collections: ReadonlySet<string>
): Promise<Set<string>> => {
  const keys = new Set<string>();
  const list = async (url: URL): Promise<v.InferOutput<typeof listedSchema>> =>
    v.parse(listedSchema, await (await engine.fetch(new Request(url))).json());

  for (const collection of collections) {
    let cursor: string | undefined;

    do {
      const url = new URL(
        `${account.endpoint}/xrpc/com.atproto.repo.listRecords`
      );

      url.searchParams.set("repo", account.did);
      url.searchParams.set("collection", collection);
      url.searchParams.set("limit", "100");

      if (cursor !== undefined) {
        url.searchParams.set("cursor", cursor);
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- each page's cursor comes from the page before it.
      const page = await list(url);

      for (const { uri } of page.records) {
        keys.add(`${collection}/${uri.split("/").at(-1) ?? ""}`);
      }

      cursor = page.records.length > 0 ? page.cursor : undefined;
    } while (cursor !== undefined);
  }

  return keys;
};

/** Records as `com.atproto.repo.applyWrites` takes them: each one whose rkey is already there replaced, so a fixture can be applied again, or changed and re-applied. */
const seedWrites = (
  records: readonly SeedRecord[],
  existing: ReadonlySet<string>
): Array<Record<string, unknown>> =>
  records.map(({ collection, rkey, record }) => ({
    $type:
      rkey !== undefined && existing.has(`${collection}/${rkey}`)
        ? "com.atproto.repo.applyWrites#update"
        : "com.atproto.repo.applyWrites#create",
    collection,
    ...(rkey !== undefined && { rkey }),
    value: { $type: collection, ...record }
  }));

/** The collections of `records` that name their rkeys: those a seed may replace records in. */
const keyedCollections = (records: readonly SeedRecord[]): Set<string> =>
  new Set(
    records
      .filter(({ rkey }) => rkey !== undefined)
      .map(({ collection }) => collection)
  );

const readState = async (file: string): Promise<State> => {
  const json = await readJson(file);

  if (json === undefined) {
    return { version: VERSION, accounts: [] };
  }

  if (v.is(olderSchema, json)) {
    throw new Error(
      `${file} was made by an older Terrarium, whose accounts name other addresses. Delete its directory and start again.`
    );
  }

  const state = checked(file, stateSchema, json);
  const { reference, ...read } = state;

  // A Terrarium with a single reference PDS kept it as `reference`, and started it with the sandbox only for an account on it. One with accounts is that PDS, by the name it has always had; one without is left as it was, unstarted, and its secrets are taken up when it's next started.
  return reference === undefined ||
    !read.accounts.some(({ engine }) => engine === "reference")
    ? state
    : {
        ...read,
        references: { [DEFAULT_REFERENCE_PDS]: reference, ...read.references }
      };
};

const sessionSchema = v.object({ accessJwt: v.string() });
const createdSchema = v.object({ did: v.string() });

/** What the event log calls a reference PDS: `pds:reference` for the default one, beside each Cirrus account's `pds:<name>`, whose names it shares. */
const referenceComponent = (name: string): string => `pds:${name}`;

/** A reference PDS as an engine: one process for every account on it. Writes are made as the account, signed in with its password, since the reference PDS has no bearer token of its own for that. Loaded when one is first started, with `ws`, which a sandbox without it never needs. */
const referenceEngine = async (
  component: string,
  ...options: Parameters<typeof startReference>
): Promise<Engine> => {
  const { startReference } = await import("./engines/reference");
  const engine = await startReference(...options);

  return {
    ...engine,
    component,
    async authorization(account) {
      const response = await engine.fetch(
        new Request(
          `${account.endpoint}/xrpc/com.atproto.server.createSession`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              identifier: account.did,
              password: account.password
            })
          }
        )
      );

      if (!response.ok) {
        throw new Error(
          `${account.handle} couldn't sign in on the reference PDS: ${inert(await response.text())}`
        );
      }

      return `Bearer ${v.parse(sessionSchema, await response.json()).accessJwt}`;
    }
  };
};

/** A group as callers see it: where it is and what it's called as its DID document says now (`named`), which a move changes; the handle and host it was made with only when the document doesn't say. */
const groupView = (
  {
    name,
    did,
    handle,
    founder,
    host = DEFAULT_GROUP_HOST
  }: v.InferOutput<typeof storedGroupSchema>,
  named: PlcIdentity | undefined
): Group => ({
  name,
  did,
  handle: named?.handle ?? handle,
  endpoint: named?.pds ?? `https://${groupHostNames(host).host}`,
  founder
});

/** A group host the sandbox has started: its name, where it is, and how the calls in `./groups` reach it, through the sandbox, as any app in it would. */
interface GroupHostRunning {
  readonly name: string;
  readonly names: GroupHostNames;
  readonly engine: GroupHostEngine;
  readonly client: GroupHostClient;
}

/** The account that publishes Atmosphere Groups' lexicons, at the domain that holds them, as `atgrp.org` does on the network. */
const ATGRP_ACCOUNT = { name: "atgrp", handle: "atgrp.org" } as const;

export const createTerrarium = async ({
  dir,
  host = DEFAULT_HOST,
  ports = DEFAULT_PORTS,
  listen = false,
  groupHost
}: TerrariumOptions = {}): Promise<Terrarium> => {
  const stateFile = dir && join(dir, "terrarium.json");
  /** The state directory, until `dispose` gives it up, or this does because the sandbox couldn't be made. */
  const directory = new DisposableStack();
  using unmade = new DisposableStack();

  unmade.use(directory);

  if (dir) {
    await openStateDirectory(dir);
    directory.use(await lockDirectory(dir));
  }

  const events = createEventLog(dir && join(dir, "events.jsonl"));

  // What it has yet to write is written before the directory may be another sandbox's.
  directory.defer(() => {
    events.closeFile();
  });

  /** Record an event in the sandbox's log. */
  const note = (event: NewEvent): TerrariumEvent => events.record(event);
  /** A component that didn't start, said in the event log and in the error, which names it: started beside others, it isn't simply the last to have said it was starting. */
  const notStarted = (component: string, error: unknown): Error => {
    const message = error instanceof Error ? error.message : String(error);

    note({
      kind: "lifecycle",
      from: component,
      failed: true,
      data: { state: "stopped", message }
    });

    return new Error(`Terrarium couldn't start ${component}: ${message}`, {
      cause: error
    });
  };

  note({ kind: "lifecycle", from: "terrarium", data: { state: "starting" } });

  const plc = await createPlc({
    ...(dir && { file: join(dir, "plc.json") }),
    record: note
  });
  const state: State = stateFile
    ? await readState(stateFile)
    : { version: VERSION, accounts: [] };
  const stored: StoredAccount[] = state.accounts;
  state.groups ??= [];

  const storedGroups = state.groups;
  /** Each reference PDS the sandbox has started, by name, in the order they were first asked for: kept in the state file as `references`. */
  const storedReferences = new Map(Object.entries(state.references ?? {}));
  /** The group hosts, by name, in the order they were given, once they've started. */
  const groupHosts = new Map<string, GroupHostRunning>();
  /** Each account's PDS, by the host its DID document names. The reference PDS is one, at one host, for every account on it. */
  const engines = new Map<string, Hosted>();
  /** Each reference PDS, by name, once something needs it, and the private control API its interception forwards the sandbox's addresses to. */
  const references = new Map<
    string,
    Promise<{ engine: Engine; api: Listening }>
  >();
  /** Apps put inside the sandbox, by host. */
  const mounted = new Map<string, (request: Request) => Promise<Response>>();
  /** Ports given to PDSes still starting, which nothing asked for meanwhile may be given too, and those something else turned out to have. */
  const reserved = new Set<number>();
  /** Accounts still being made, whose names and handles nothing asked for meanwhile may take too, and the reference PDS each is being made on. */
  const making: Array<{
    readonly name: string;
    readonly handle: string;
    readonly pds?: string | undefined;
  }> = [];
  /** The names of groups still being made, which nothing asked for meanwhile may take too, on another host either. */
  const makingGroups = new Set<string>();
  /** Where a Cirrus account's data is kept, with a state directory. */
  const storageOf = (name: string): string | undefined =>
    dir === undefined ? undefined : resolve(dir, "pds", name);
  /** When each account and group was asked for. */
  const turns = new WeakMap<object, number>();
  let asked = 0;
  /** Put what was asked for into its list after everything asked for before it, whichever was made first: each list is in the order things were asked for, as it is when each is made after the one before. What the state file held was asked for before any of it. */
  const inTurn = <T extends object>(list: T[], item: T, turn: number): void => {
    turns.set(item, turn);

    const later = list.findIndex((other) => (turns.get(other) ?? 0) > turn);

    list.splice(later === -1 ? list.length : later, 0, item);
  };
  /** Where a DID's document says it is now, as the sandbox's directory holds it: its PDS's host and its handle. Nothing for a DID that isn't a `did:plc`, which only its own host can say. */
  const identityOf = (
    did: string
  ): { host?: string; handle?: string } | undefined => {
    if (!did.startsWith("did:plc:")) {
      return undefined;
    }

    const { pds, handle } = plc.current(did) ?? {};

    return {
      ...(pds !== undefined &&
        URL.canParse(pds) && { host: new URL(pds).host }),
      ...(handle !== undefined && { handle })
    };
  };
  const jetstream = createJetstream(
    dir && join(dir, "jetstream.jsonl"),
    note,
    identityOf
  );

  directory.defer(() => {
    jetstream.closeFile();
  });

  const local = listen
    ? {
        plc: `http://${host}:${String(ports.plc)}`,
        jetstream: `ws://${host}:${String(ports.jetstream)}/subscribe`
      }
    : undefined;
  /**
   * Where the sandbox is in its life: `starting` until everything it starts with is ready, then `ready`; `disposing` from the first `dispose` until everything it started has stopped, then `disposed`. It's used while starting too, as its own start makes accounts and publishes lexicons through it. From `disposing` on, it does nothing more (`alive`).
   */
  let lifecycle: "starting" | "ready" | "disposing" | "disposed" = "starting";
  /** Whether it's being or has been disposed. */
  const over = (): boolean =>
    lifecycle === "disposing" || lifecycle === "disposed";
  /** Refuse to do anything more once it's being or has been disposed. */
  const alive = (doing: string): void => {
    if (over()) {
      throw new Error(
        `This sandbox has been disposed, so it can't ${doing}: make another with createTerrarium.`
      );
    }
  };
  /** Aborted by `dispose`, for a start that would otherwise hold it up. */
  const stopping = new AbortController();
  /** Starts under way, which `dispose` waits for: each then finds the sandbox disposing, and stops what it started rather than leave it running. */
  const underway = new Set<Promise<unknown>>();
  const track = async <T>(starting: Promise<T>): Promise<T> => {
    underway.add(starting);

    try {
      return await starting;
    } finally {
      underway.delete(starting);
    }
  };

  /** What to say of an engine whose process has died, by its host: nothing for one that hasn't. */
  const crashOf = (at: string): string | undefined => {
    const hosted = engines.get(at);

    return hosted?.life.state === "crashed"
      ? `${hosted.component} stopped on its own: ${hosted.life.why}`
      : undefined;
  };
  /** The engine at a host, if there is one: refused, saying how it ended, once its process has died, rather than asked at a port nothing listens on. */
  const engineAt = (at: string): Engine | undefined => {
    const crash = crashOf(at);

    if (crash !== undefined) {
      throw new Error(crash);
    }

    return engines.get(at)?.engine;
  };

  /** The name of the reference PDS an account on one is on: the first label of the host its `endpoint` names. */
  const pdsOf = (account: StoredAccount): string =>
    new URL(account.endpoint).hostname.slice(0, -`.${PDS_DOMAIN}`.length);

  const localOf = (account: StoredAccount): string | undefined => {
    // A reference PDS's port is its own, wherever it was when the account was made.
    const { port } =
      (account.engine === "reference"
        ? storedReferences.get(pdsOf(account))
        : undefined) ?? account;

    return listen ? `http://${host}:${String(port)}` : undefined;
  };

  const dataOf = (account: StoredAccount): Account => {
    // Where nothing answers any more isn't an address to give.
    const alias =
      crashOf(new URL(account.endpoint).host) === undefined
        ? localOf(account)
        : undefined;

    return {
      name: account.name,
      did: account.did,
      handle: account.handle,
      engine: account.engine ?? "cirrus",
      ...(account.engine === "reference" && { pds: pdsOf(account) }),
      endpoint: account.endpoint,
      ...(alias !== undefined && { local: alias }),
      password: account.password
    };
  };

  /** An account as callers in this process see it. */
  const publicView = (account: StoredAccount): InProcessAccount =>
    // oxlint-disable-next-line eslint/no-use-before-define -- an account signs in through the sandbox, which exists by the time anyone asks for one.
    accountIn(terrarium, dataOf(account));

  /** Feed a PDS's firehose to Jetstream, from `cursor` if it's given one, and pick it up again if it drops, for as long as the sandbox runs. */
  const follow = async (
    hosted: Hosted,
    endpoint: string,
    tries = 0,
    cursor?: number
  ): Promise<void> => {
    const { engine, component } = hosted;
    /** The last frame it sent, which says where to go on from: read only if the firehose drops. */
    let last: Uint8Array | undefined;
    let closed = false as boolean;

    await within(
      START_MS,
      engine.upgrade(
        `${endpoint}/xrpc/com.atproto.sync.subscribeRepos${cursor === undefined ? "" : `?cursor=${String(cursor)}`}`,
        (socket) => {
          socket.addEventListener("message", ({ data }) => {
            // An ArrayBuffer from workerd, a Buffer from `ws`.
            if (data instanceof ArrayBuffer || data instanceof Uint8Array) {
              last = new Uint8Array(data);
              jetstream.ingest(last, component, new URL(endpoint).host);
            }
          });
          socket.addEventListener("close", () => {
            closed = true;

            if (hosted.life.state === "running") {
              const since = last && seqOf(last);

              become(hosted, {
                state: "reconnecting",
                tries: last === undefined ? tries : 0
              });
              // oxlint-disable-next-line eslint/no-use-before-define -- follow and refollow call each other, so one has to come first; this runs once the firehose drops, long after both exist.
              void refollow(hosted, endpoint, since ?? cursor);
            }
          });
        }
      ),
      () => `${component}'s firehose didn't open in ${seconds(START_MS)}.`
    );

    if (closed) {
      throw new Error("its firehose closed as it opened");
    }

    // Its process may have died, or the sandbox be stopping it, while it opened.
    if (
      hosted.life.state === "starting" ||
      hosted.life.state === "reconnecting"
    ) {
      become(hosted, { state: "running", tries });
    }
  };

  /** How often a host's firehose has been asked for again, while it's still wanted: not once its process has died, or it's being stopped. */
  const triesOf = ({ life }: Hosted): number | undefined =>
    life.state === "reconnecting" ? life.tries : undefined;

  /** Follow a PDS's firehose again after it drops, from the last event it sent, waiting longer before each try. A PDS can stop being there to follow, which mustn't take the process holding the sandbox with it, and nothing else would say so. */
  const refollow = async (
    hosted: Hosted,
    endpoint: string,
    cursor: number | undefined
  ): Promise<void> => {
    let error: unknown = new Error("it closes every connection");

    for (;;) {
      const wait = RETRY_MS[triesOf(hosted) ?? 0];

      if (wait === undefined) {
        const message = `Terrarium lost ${endpoint}'s firehose and couldn't reconnect (${error instanceof Error ? error.message : String(error)}), so Jetstream no longer carries its accounts' events.`;

        become(hosted, { state: "lost" });
        note({
          kind: "lifecycle",
          from: hosted.component,
          failed: true,
          data: { state: "lost", message }
        });
        console.error(inert(message));

        return;
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- each try waits for the one before it to have failed.
      await sleep(wait, undefined, { ref: false });

      const tries = triesOf(hosted);

      if (tries === undefined) {
        return;
      }

      become(hosted, { state: "reconnecting", tries: tries + 1 });

      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- see above.
        await follow(hosted, endpoint, tries + 1, cursor);
        note({
          kind: "lifecycle",
          from: hosted.component,
          data: {
            state: "ready",
            message: `Its firehose dropped, and Jetstream follows it again${cursor === undefined ? "" : `, from ${String(cursor)}`}.`
          }
        });

        return;
      } catch (failed) {
        error = failed;
      }

      if (triesOf(hosted) === undefined) {
        return;
      }
    }
  };

  /** Notice an engine's process ending on its own, so nothing takes it for one that's running. */
  const watch = async (hosted: Hosted): Promise<void> => {
    const why = await hosted.engine.died;

    if (
      why !== undefined &&
      hosted.life.state !== "stopping" &&
      hosted.life.state !== "stopped"
    ) {
      become(hosted, { state: "crashed", why });
      console.error(
        `Terrarium's ${hosted.component} stopped on its own: ${why}`
      );
    }
  };

  /** Put a PDS or group host at its host, once: a second for a host that has one is refused, rather than put in the first's place, where the first would run on with nothing left to stop it. Refused too once the sandbox is disposing, which would never stop it. Whoever started it stops it then. */
  const register = (at: string, engine: Engine): Hosted => {
    alive(`start ${engine.component}`);

    const there = engines.get(at);

    if (there) {
      throw new Error(
        `${there.component} is already at ${at}, so ${engine.component} can't be.`
      );
    }

    const hosted: Hosted = {
      engine,
      component: engine.component,
      life: { state: "starting" }
    };

    engines.set(at, hosted);
    void watch(hosted);

    return hosted;
  };
  /** Take a PDS or group host away from its host, if it's still the one there. */
  const unregister = (at: string, hosted: Hosted): void => {
    become(hosted, { state: "stopping" });

    if (engines.get(at) === hosted) {
      engines.delete(at);
    }
  };

  const save = async (): Promise<void> => {
    // Once it's disposed, the directory may be another sandbox's.
    if (!stateFile || lifecycle === "disposed") {
      return;
    }

    await track(
      replaceFile(stateFile, () =>
        JSON.stringify(
          {
            ...state,
            // Left out when there's none, as a Terrarium before them left it out.
            references:
              storedReferences.size > 0
                ? Object.fromEntries(storedReferences)
                : undefined
          },
          null,
          2
        )
      )
    );
  };

  const byHandle = (handle: string): StoredAccount | undefined =>
    stored.find((account) => account.handle === handle.toLowerCase());

  /** The sandbox's group host at an endpoint, such as the one a group's DID document names. */
  const groupHostAt = (endpoint: string): GroupHostRunning | undefined =>
    [...groupHosts.values()].find(
      ({ names }) =>
        URL.canParse(endpoint) && new URL(endpoint).host === names.host
    );

  /** A group as callers see it, as its DID document says now. */
  const groupOf = (group: v.InferOutput<typeof storedGroupSchema>): Group => {
    const view = groupView(group, plc.current(group.did));
    const origin = listen
      ? groupHostAt(view.endpoint)?.engine.origin
      : undefined;

    return origin === undefined ? view : { ...view, local: origin };
  };

  /** The group host whose handle domain a name is under, which vouches for the handles there, as it answers their `/.well-known/atproto-did`. */
  const handleHostOf = (name: string): GroupHostRunning | undefined =>
    [...groupHosts.values()].find(({ names }) =>
      name.toLowerCase().endsWith(`.${names.handleDomain}`)
    );

  /** The running reference PDS whose handle domain a name is under, which vouches for the handles there, as it answers their `/.well-known/atproto-did`, whether or not the sandbox made the account: one an app signed up there itself, say. */
  const referenceOfHandle = (name: string): Engine | undefined => {
    const lower = name.toLowerCase();
    const vouching = [...storedReferences.keys()]
      .map((each) => referencePdsNames(each))
      .find(({ handleDomain }) => lower.endsWith(`.${handleDomain}`));

    return vouching && engineAt(vouching.host);
  };

  /**
   * The DID a handle names: an account's, or whatever the group host whose domain it's under says, as it answers the handle's `/.well-known/atproto-did`. A group's handle is its host's to vouch for, whether the group was made through `createGroup` or on the host directly, and whether the DID it names still names it back is the DID document's to say, as on the network: a group that moved to another host has the new host's handle in its document, and the old one no longer verifies.
   */
  const didOfHandle = async (handle: string): Promise<string | undefined> => {
    const account = byHandle(handle);

    if (account) {
      return account.did;
    }

    const answer = await (
      handleHostOf(handle)?.engine ?? referenceOfHandle(handle)
    )?.fetch(new Request(`https://${handle}/.well-known/atproto-did`));
    const did = answer?.ok ? (await answer.text()).trim() : "";

    return did.startsWith("did:") ? did : undefined;
  };

  const isJetstream = (url: URL): boolean =>
    JETSTREAM_HOSTS.has(url.hostname) ||
    (local !== undefined && url.host === new URL(local.jetstream).host);

  /** The DID that publishes a domain's lexicons, if one of the sandbox's accounts does. */
  const lexiconPublisher = (authority: string): string | undefined =>
    state.lexicons?.[authority.toLowerCase()];

  const owns = (target: string | URL): boolean => {
    const url = new URL(target);
    const doh = dohHandle(url);
    const authority = dohLexicon(url);

    return (
      url.hostname === PLC_HOST ||
      isJetstream(url) ||
      APPVIEW_HOSTS.has(url.hostname) ||
      SLINGSHOT_HOSTS.has(url.hostname) ||
      url.hostname === CDN_HOST ||
      isSandboxHost(url.hostname) ||
      (doh !== undefined &&
        (byHandle(doh) !== undefined ||
          handleHostOf(doh) !== undefined ||
          referenceOfHandle(doh) !== undefined)) ||
      (authority !== undefined && lexiconPublisher(authority) !== undefined) ||
      // An account at a real domain owns that domain's handle lookup, and only that.
      (isWellKnownDid(url) && byHandle(url.hostname) !== undefined)
    );
  };

  /** An account's `app.bsky.actor.profile`, for the AppView to show. */
  const profileOf = async (
    account: StoredAccount
  ): Promise<Profile | undefined> => {
    const engine = engineAt(new URL(account.endpoint).host);
    const response = await engine?.fetch(
      new Request(
        `${account.endpoint}/xrpc/com.atproto.repo.getRecord?repo=${account.did}&collection=app.bsky.actor.profile&rkey=self`
      )
    );
    const parsed = v.safeParse(
      v.object({
        value: v.object({
          displayName: v.optional(v.string()),
          description: v.optional(v.string())
        })
      }),
      response?.ok ? await response.json() : undefined
    );

    return parsed.success ? parsed.output.value : undefined;
  };

  const bluesky = appview(() =>
    stored.map((account) => ({
      did: account.did,
      handle: account.handle,
      profile: async (): Promise<Profile | undefined> => profileOf(account)
    }))
  );

  const microcosm = slingshot(
    () => [...stored, ...storedGroups.map(groupOf)],
    async (request) => plc.fetch(request)
  );

  // From the PDS the DID document names, as the real CDN finds it: wherever the account or group is now, and whoever made it.
  const images = cdn(async (did, cid) => {
    const pds = identityOf(did)?.host;
    const engine = pds === undefined ? undefined : engineAt(pds);

    if (pds === undefined || !engine) {
      return undefined;
    }

    return engine.fetch(
      new Request(
        `https://${pds}/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(did)}&cid=${encodeURIComponent(cid)}`
      )
    );
  });

  /** Hand a request that came by way of `from` to the service at its host, saying in `trace` which one that was. */
  const dispatch = async (
    request: Request,
    trace: Trace,
    from: string | undefined
  ): Promise<Response> => {
    const url = new URL(request.url);

    if (
      url.hostname === PLC_HOST ||
      (local !== undefined && url.origin === local.plc)
    ) {
      trace.to = "plc";

      return plc.fetch(request);
    }

    if (isJetstream(url)) {
      trace.to = "jetstream";

      return (
        refusal(jetstream, url) ??
        new Response("Jetstream speaks WebSocket.", { status: 426 })
      );
    }

    if (APPVIEW_HOSTS.has(url.hostname)) {
      trace.to = "appview";

      return bluesky(request);
    }

    if (SLINGSHOT_HOSTS.has(url.hostname)) {
      trace.to = "slingshot";

      return microcosm(request);
    }

    if (url.hostname === CDN_HOST) {
      trace.to = "cdn";

      return images(request);
    }

    const engine = engineAt(url.host);

    if (engine) {
      trace.to = engine.component;

      return engine.fetch(request);
    }

    // A group's handle, whose /.well-known/atproto-did its host answers by the name it was asked at.
    const handledBy = handleHostOf(url.hostname);

    if (handledBy) {
      trace.to = `host:${handledBy.name}`;

      return handledBy.engine.fetch(request);
    }

    const app = mounted.get(url.host);

    if (app) {
      const consoleOf = [...groupHosts.values()].find(
        ({ names }) => names.console === url.host
      );

      trace.to = consoleOf ? `console:${consoleOf.name}` : `app:${url.host}`;

      // For every app, whether or not its dev server knows of Terrarium.
      if (
        actsHere(url.pathname) &&
        !(isBrowsers(from) && isOwnPage(request.headers.get("sec-fetch-site")))
      ) {
        return new Response(
          `${url.pathname} acts on the machine ${url.host} runs on: only its own page may ask for it.`,
          { status: 403 }
        );
      }

      return app(request);
    }

    const handled = byHandle(url.hostname);

    if (handled && isWellKnownDid(url)) {
      trace.to = "identity";
      trace.lookup = { name: url.hostname, did: handled.did };

      return new Response(handled.did, {
        headers: { "content-type": "text/plain" }
      });
    }

    // A handle under a reference PDS's domain that the sandbox didn't make, such as one an app signed up there itself, which that PDS answers for, as bsky.social does for its own.
    const vouching = referenceOfHandle(url.hostname);

    if (vouching) {
      trace.to = vouching.component;

      return vouching.fetch(request);
    }

    const doh = dohHandle(url);

    if (doh !== undefined) {
      const did = await didOfHandle(doh);

      trace.to = "identity";
      trace.lookup = { name: `_atproto.${doh}`, did: did ?? null };

      return dohAnswer(`_atproto.${doh}`, did);
    }

    const authority = dohLexicon(url);

    if (authority !== undefined) {
      const did = lexiconPublisher(authority);

      trace.to = "identity";
      trace.lookup = { name: `_lexicon.${authority}`, did: did ?? null };

      return dohAnswer(`_lexicon.${authority}`, did);
    }

    return new Response(`Terrarium has no service at ${url.origin}.`, {
      status: 502
    });
  };

  /** Route a request, and record it in the event log as from `from`. */
  const route = async (request: Request, from?: string): Promise<Response> =>
    observe(events, request, from, async (trace) =>
      dispatch(request, trace, from)
    );

  /** Publish a `#atproto_kem` key for an account made before spaces, as `pds spaces kem --publish` does for a Cirrus: an update to its DID document, so it keeps its DID. */
  const publishKemKey = async (account: CirrusAccount): Promise<string> => {
    const kemKey = await newKemKey();
    const audit = v.parse(
      defs.indexedEntryLog,
      await (
        await plc.fetch(
          new Request(`https://${PLC_HOST}/${account.did}/log/audit`)
        )
      ).json()
    );
    const last = audit.findLast((entry) => !entry.nullified);

    if (!last || last.operation.type === "plc_tombstone") {
      throw new Error(`${account.did} has no DID document to add a key to.`);
    }

    const { rotationKeys, alsoKnownAs, verificationMethods, services } =
      normalizeOp(last.operation);
    const update = await signOperation(
      {
        type: "plc_operation",
        prev: last.cid,
        rotationKeys,
        alsoKnownAs,
        verificationMethods: {
          ...verificationMethods,
          atproto_kem: await (await kemKeyFrom(kemKey)).exportPublicKey("did")
        },
        services
      },
      await keyFrom(account.rotationKey)
    );
    const published = await plc.fetch(
      new Request(`https://${PLC_HOST}/${account.did}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(update)
      })
    );

    if (!published.ok) {
      throw new Error(
        `The PLC directory refused ${account.did}'s #atproto_kem key: ${inert(await published.text())}`
      );
    }

    return kemKey;
  };

  /** The next port from `ports.pds` that no PDS has: one more than the last Cirrus account's, or the last given to one still starting, past the reference PDSes' and any that `fetch` refuses. */
  const nextPdsPort = (): number => {
    const referencePorts = new Set(
      [...storedReferences.values()].map((kept) => kept.port)
    );
    let port =
      Math.max(
        ports.pds - 1,
        ...stored
          .filter((account) => account.engine !== "reference")
          .map((account) => account.port),
        ...reserved
      ) + 1;

    // Past one nothing could reach it on, too.
    while (referencePorts.has(port) || isRefusedPort(port)) {
      port += 1;
    }

    return port;
  };

  /** The port a new PDS is given: the next of the PDS ports, or 0 when they're to be free ones, until it has one. */
  const newPdsPort = (): number => (ports.pds === 0 ? 0 : nextPdsPort());

  /**
   * Start a PDS on the port it was given, `kept.port`, when the sandbox answers on its ports, and otherwise on whichever is free as it binds one.
   *
   * With `ports.pds` at 0 that's how it gets the one it answers on too, each time it starts. Otherwise a new PDS's port is Terrarium's choice, so if something else has it, it's given the next. Not the first of them, which is `ports.pds` itself, nor one the state file keeps, where clients of an earlier run look for it.
   */
  const onPdsPort = async <T extends { readonly runtime: string }>(
    kept: { port: number },
    fresh: boolean,
    report: Reporter,
    startOn: (port: number) => Promise<T>
  ): Promise<T> => {
    const free = ports.pds === 0 || kept.port === 0;

    if (free || !listen) {
      const engine = await startOn(0);

      if (free) {
        kept.port = Number(new URL(engine.runtime).port);
      }

      return engine;
    }

    if (!fresh || kept.port === ports.pds) {
      return onNamedPort(
        kept.port,
        fresh ? "`ports.pds`" : `an earlier run, in ${String(stateFile)}`,
        startOn
      );
    }

    let given = false;

    return onOwnPort({
      report,
      start: startOn,
      choose() {
        // What it was given is something else's, and what it's given next is its own: neither is anyone else's from here on.
        if (given) {
          reserved.add(kept.port);
          kept.port = nextPdsPort();
          reserved.add(kept.port);
        }

        given = true;

        return kept.port;
      }
    });
  };

  /** A reference PDS as callers see it. */
  const referenceView = (name: string): ReferencePds => {
    const { host: at, handleDomain } = referencePdsNames(name);
    /** 0 until it has one. */
    const port = storedReferences.get(name)?.port ?? 0;

    return {
      name,
      endpoint: `https://${at}`,
      did: `did:web:${at}`,
      handleDomain,
      ...(listen && port !== 0 && { local: `http://${host}:${String(port)}` })
    };
  };

  /** Why a new reference PDS can't be called `name`, if it can't: an account or a group host has the name, whose PDS or host would be at the same address, or an account not being made on it has a handle under the domain it would vouch for. */
  const referenceClash = (name: string): string | undefined => {
    const { host: at, handleDomain } = referencePdsNames(name);
    const accounts = [...stored, ...making];
    // An account being made on it now has its handle there, as it should.
    const under = [
      ...stored,
      ...making.filter((claim) => claim.pds !== name)
    ].find(
      ({ handle }) =>
        handle === handleDomain || handle.endsWith(`.${handleDomain}`)
    );

    if (accounts.some((account) => account.name === name)) {
      return `${name} is an account's name, and an account on Cirrus has its PDS at https://${at}`;
    }

    if (groupHosts.has(name)) {
      return `${name} is a group host's name, at https://${at}`;
    }

    return (
      under &&
      `${under.name} has the handle ${under.handle}, under ${handleDomain}, which that PDS would vouch for itself`
    );
  };

  /** A reference PDS, started the first time something needs it: an account on it, or a caller asking for it. Its interception reaches the sandbox through a control API of its own on a loopback port, so it works whether or not this sandbox is listening. */
  const startReferencePds = async (
    name: string,
    turn: number
  ): Promise<{
    engine: Engine;
    api: Listening;
  }> => {
    const names = referencePdsNames(name);
    const component = referenceComponent(name);
    /** What a Terrarium with a single reference PDS kept of it, if it never started it with the sandbox. */
    const legacy = name === DEFAULT_REFERENCE_PDS ? state.reference : undefined;
    let kept = storedReferences.get(name);
    /** Whether this is its first start, which the state file keeps only if it gets as far as ready. */
    const fresh = kept === undefined;

    if (kept === undefined) {
      if (legacy) {
        kept = legacy;
        delete state.reference;
      } else {
        // Among the PDS ports, as a Cirrus account's is, and taken before anything here waits, so an account asked for meanwhile is given the next.
        const port = newPdsPort();

        reserved.add(port);

        try {
          kept = {
            jwtSecret: randomBytes(32).toString("hex"),
            adminPassword: randomBytes(16).toString("hex"),
            rotationKey: await newKey(),
            port
          };
        } finally {
          reserved.delete(port);
        }
      }

      // Listed, and kept, in the order they were asked for, whichever got its keys first, as accounts are. What the state file held was asked for before any of it.
      turns.set(kept, turn);

      const listed = [...storedReferences, [name, kept] as const].toSorted(
        ([, one], [, other]) => (turns.get(one) ?? 0) - (turns.get(other) ?? 0)
      );

      storedReferences.clear();

      for (const [each, secrets] of listed) {
        storedReferences.set(each, secrets);
      }

      await save();
    }

    const { port, ...secrets } = kept;
    const report = reporter(events, component);

    try {
      // Let go, last first, if it isn't followed in the end: put at its host, its process, its control API.
      await using starting = new AsyncDisposableStack();
      const { serve } = await import("./serve");
      const api = starting.use(
        // oxlint-disable-next-line eslint/no-use-before-define -- the sandbox's own API is built from these functions, and starts a reference PDS only once it exists.
        await serve(control(terrarium, { from: component }), {
          host: "127.0.0.1",
          port: 0
        })
      );

      report({ kind: "lifecycle", data: { state: "starting" } });

      const engine = await onPdsPort(
        kept,
        fresh && legacy === undefined,
        report,
        async (at) =>
          referenceEngine(component, {
            secrets,
            names,
            // Where the sandbox's other local ports are, as its Cirrus accounts' are: nowhere but this machine unless it's serving a LAN.
            host: listen ? host : DEFAULT_HOST,
            port: at,
            control: api.url,
            // The default one's where a sandbox with one reference PDS has always kept it.
            dir:
              dir === undefined
                ? undefined
                : name === DEFAULT_REFERENCE_PDS
                  ? resolve(dir, "reference")
                  : resolve(dir, "reference-pdses", name),
            report,
            signal: stopping.signal
          })
      );

      starting.defer(async () => engine.dispose());

      if (kept.port !== port) {
        await save();
      }

      report({
        kind: "lifecycle",
        data: { state: "ready", url: engine.runtime }
      });
      const hosted = register(names.host, engine);

      starting.defer(() => {
        unregister(names.host, hosted);
      });
      await follow(hosted, `https://${names.host}`);
      // Followed: the sandbox stops it, and closes its control API, when it's disposed.
      starting.move();

      return { engine, api };
    } catch (error) {
      // One that never got as far as ready on its first start isn't started again with the sandbox: what was kept of it before is put back.
      if (fresh) {
        storedReferences.delete(name);

        if (legacy) {
          state.reference = legacy;
        }

        await save();
      }

      throw notStarted(component, error);
    }
  };

  /** The reference PDS called `name`, started if it isn't yet. A new one's name is checked before anything starts. */
  const referencePds = async (name: string): Promise<Engine> => {
    let starting = references.get(name);

    if (starting === undefined) {
      if (!storedReferences.has(name)) {
        v.parse(nameSchema, name);

        const clash = referenceClash(name);

        if (clash !== undefined) {
          throw new Error(
            `There can't be a reference PDS called ${name}: ${clash}.`
          );
        }
      }

      asked += 1;
      starting = track(startReferencePds(name, asked));
      references.set(name, starting);
    }

    try {
      await starting;
    } catch (error) {
      // Not left broken: the next account to need it tries again.
      if (references.get(name) === starting) {
        references.delete(name);
      }

      throw error;
    }

    // Refused if its process has died since, rather than started again: without a state directory its accounts went with it, and one that's there again says nothing of what stopped it, which is for whoever runs the test to know.
    const engine = engineAt(referencePdsNames(name).host);

    if (engine === undefined) {
      throw new Error(`The reference PDS ${name} has been stopped.`);
    }

    return engine;
  };

  /** Start the PDS an account is on. A `fresh` account's port may still change. */
  const start = async (
    account: StoredAccount,
    fresh = false
  ): Promise<void> => {
    if (account.engine === "reference") {
      await referencePds(pdsOf(account));

      return;
    }

    const endpoint = new URL(account.endpoint);

    if (account.kemKey === undefined) {
      account.kemKey = await publishKemKey(account);
      await save();
    }

    const component = `pds:${account.name}`;
    const report = reporter(events, component);
    const { kemKey } = account;
    const storage = storageOf(account.name);

    try {
      // Let go, last first, if it isn't followed in the end: put at its host, then its `workerd`.
      await using starting = new AsyncDisposableStack();
      const cirrus = starting.use(
        await startingCirrus(async () => {
          // Its turn may come once the sandbox is being disposed, when there's no starting it.
          alive(`start ${component}`);
          report({ kind: "lifecycle", data: { state: "starting" } });

          return onPdsPort(account, fresh, report, async (at) =>
            startCirrus({
              account: {
                did: account.did,
                handle: account.handle,
                hostname: endpoint.host,
                password: account.password,
                signingKey: account.signingKey,
                kemKey
              },
              ...(storage !== undefined && { persist: storage }),
              outbound: async (request) => route(request, component),
              output: workerdLogs(report),
              ...(listen && { listen: { host, port: at } })
            })
          );
        })
      );

      report({
        kind: "lifecycle",
        data: { state: "ready", url: localOf(account) ?? cirrus.runtime }
      });

      const engine: Engine = {
        ...cirrus,
        component,
        // Cirrus takes a bearer token for writes outside OAuth, which nothing outside this process holds.
        // oxlint-disable-next-line unicorn/no-useless-promise-resolve-reject -- `promise-function-async` wants `async` here and `require-await` then wants a promise returned: the token is already at hand.
        authorization: async () => Promise.resolve(`Bearer ${cirrus.authToken}`)
      };

      const hosted = register(endpoint.host, engine);

      starting.defer(() => {
        unregister(endpoint.host, hosted);
      });
      await follow(hosted, endpoint.origin);
      // Followed: the sandbox stops it when it's disposed.
      starting.move();
    } catch (error) {
      throw notStarted(component, error);
    }
  };

  /** Start the PDS of an account being made, and if it doesn't start, remove whatever it had written, so the account can be asked for again. */
  const startNew = async (account: StoredAccount): Promise<void> => {
    try {
      await start(account, true);
    } catch (error) {
      const storage = storageOf(account.name);

      if (storage !== undefined) {
        await rm(storage, { recursive: true, force: true, maxRetries: 5 });
      }

      throw error;
    }
  };

  const connect = (url: string): SocketLike => {
    alive("connect to Jetstream");

    const target = new URL(url);
    let connection: JetstreamConnection | undefined;
    let closed = false;
    const hangUp = (event: { code: number; reason: string }): void => {
      if (closed) {
        return;
      }

      closed = true;
      connection?.close();
      // oxlint-disable-next-line eslint/no-use-before-define -- the socket's close hangs up and hanging up tells the socket, so one has to come first; this runs only once the socket exists.
      queueMicrotask(() => socket.onclose?.(event));
    };
    const socket: SocketLike = {
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send() {
        connection?.receive();
      },
      close() {
        hangUp({ code: 1005, reason: "" });
      }
    };

    // Opened on the next tick, as a real socket is, so a client can set its handlers first.
    queueMicrotask(() => {
      connection = isJetstream(target)
        ? accept(jetstream, target, {
            // Each message in a later task, as the network delivers them: a replay mustn't arrive before the client has finished reacting to the open.
            send(data) {
              setTimeout(() => {
                if (!closed) {
                  socket.onmessage?.({ data });
                }
              }, 0);
            },
            close(code, reason) {
              hangUp({ code, reason });
            }
          })
        : undefined;

      if (!connection) {
        // Only Jetstream takes a socket: one to a PDS's own firehose at its address, say, fails here, which the app under test may not say.
        note({
          kind: "request",
          to: isJetstream(target) ? "jetstream" : "none",
          failed: true,
          data: {
            method: "GET",
            url: `${target.origin}${target.pathname}`,
            ms: 0,
            error: {
              message: isJetstream(target)
                ? `Jetstream subscribes at ${SUBSCRIBE} or ${SUBSCRIBE_EVENTS}.`
                : "Only Jetstream takes a WebSocket in the sandbox."
            }
          }
        });
        closed = true;
        socket.onerror?.();
        socket.onclose?.({ code: 1006, reason: "" });

        return;
      }

      socket.onopen?.();
    });

    return socket;
  };

  /** An account, as the group host's callers need it: by its name, signed in with its password. */
  const person = (name: string): StoredAccount => {
    const found = stored.find((account) => account.name === name);

    if (!found) {
      throw new Error(`There's no account called ${name}.`);
    }

    return found;
  };

  const storedGroup = (
    name: string
  ): v.InferOutput<typeof storedGroupSchema> => {
    const found = storedGroups.find((group) => group.name === name);

    if (!found) {
      throw new Error(`There's no group called ${name}.`);
    }

    return found;
  };

  /** Is a group host running? Every group method needs one. */
  const needGroupHost = (): void => {
    if (groupHosts.size === 0) {
      throw new Error(
        "This sandbox has no group host: start it with `groupHost: { command }` or `groupHost: { worker }`."
      );
    }
  };

  /** The group host called `name`, or the first, running. */
  const groupHostOf = (name?: string): GroupHostRunning => {
    needGroupHost();

    const found =
      name === undefined ? [...groupHosts.values()][0] : groupHosts.get(name);

    if (!found) {
      throw new Error(
        `This sandbox has no group host called ${String(name)}: it has ${[...groupHosts.keys()].join(", ")}.`
      );
    }

    return found;
  };

  /** The group host a group's DID document names as its PDS: where it is now, wherever it was made. */
  const hostOfGroup = (
    group: v.InferOutput<typeof storedGroupSchema>
  ): GroupHostRunning => {
    const { endpoint } = groupOf(group);
    const found = groupHostAt(endpoint);

    if (!found) {
      throw new Error(
        `${group.name}'s DID document names ${endpoint} as its PDS, which isn't one of this sandbox's group hosts.`
      );
    }

    return found;
  };

  /** The group hosts' names, checked before anything starts, since they start together: each its own, and none an account's or a reference PDS's, as each account's PDS is at `<name>.terrarium.test`, as each reference PDS is at its own, `reference.terrarium.test` for the default one, and `atgrp`'s is made beside them. */
  const groupHostNamesOf = (
    configs: readonly GroupHostConfig[]
  ): readonly string[] => {
    const taken = new Set([
      REFERENCE_HOST,
      groupHostNames(ATGRP_ACCOUNT.name).host,
      ...stored.map(({ endpoint }) => new URL(endpoint).host),
      ...[...storedReferences.keys()].map(
        (name) => referencePdsNames(name).host
      )
    ]);

    return configs.map((config) => {
      const name = v.parse(nameSchema, config.name ?? DEFAULT_GROUP_HOST);
      const { host: at } = groupHostNames(name);

      if (taken.has(at)) {
        throw new Error(
          `There's already a host at ${at}: give each group host a \`name\` of its own, and none an account's or a reference PDS's.`
        );
      }

      taken.add(at);

      return name;
    });
  };

  /** A group host and its console, started with the sandbox. */
  const startGroupHostNamed = async (
    config: GroupHostConfig,
    name: string
  ): Promise<void> => {
    const names = groupHostNames(name);
    const component = `host:${name}`;

    note({ kind: "lifecycle", from: component, data: { state: "starting" } });

    try {
      // Let go, last first, if it isn't followed in the end: put at its host, then the host and its console.
      await using starting = new AsyncDisposableStack();
      // Loaded when a group host first starts: with its proxy, its DNS server and its Worker host, which a sandbox without one never needs.
      const { startGroupHost } = await import("./engines/group-host");
      // oxlint-disable-next-line eslint/no-use-before-define -- the group host's proxy answers from the sandbox, which starts it only once it exists.
      const started = await startGroupHost(terrarium, {
        ...config,
        name,
        // `groups` is kept where a sandbox with one host has always kept it.
        ...(dir !== undefined && {
          dir:
            name === DEFAULT_GROUP_HOST
              ? resolve(dir, "groups")
              : resolve(dir, "group-hosts", name)
        })
      });

      starting.defer(async () => started.dispose());

      const engine: Engine = {
        runtime: started.runtimes[0] ?? "",
        component,
        fetch: async (request) => started.fetch(request),
        upgrade: async (url, hear) => started.upgrade(url, hear),
        died: started.died,
        dispose: async () => started.dispose(),
        authorization() {
          throw new Error("A group is written as by its members, not seeded.");
        }
      };

      const hosted = register(names.host, engine);

      starting.defer(() => {
        unregister(names.host, hosted);
      });
      groupHosts.set(name, {
        name,
        names,
        engine: started,
        client: {
          fetch: async (request) => route(request, "terrarium"),
          host: `https://${names.host}`,
          did: `did:web:${names.host}`
        }
      });
      note({
        kind: "lifecycle",
        from: component,
        data: { state: "ready", url: engine.runtime }
      });

      if (started.console) {
        mounted.set(names.console, started.console);
        note({
          kind: "lifecycle",
          from: `console:${name}`,
          data: { state: "ready", url: started.runtimes[1] ?? "" }
        });
      }

      await follow(hosted, `https://${names.host}`);
      // Followed: the sandbox stops it when it's disposed.
      starting.move();
    } catch (error) {
      throw notStarted(component, error);
    }
  };

  /** Atmosphere Groups' lexicons, published from the account at `atgrp.org` for members' PDSes to find when an app asks for one of its permission sets: once its PDS has started (`started`), or once it's made, when it isn't there yet. They need that PDS and nothing else, not even the group hosts. */
  const publishGroupLexicons = async (
    started: Promise<void> | undefined
  ): Promise<void> => {
    // oxlint-disable-next-line eslint/no-use-before-define -- run once the sandbox exists, as it starts.
    await (started ?? terrarium.createAccount(ATGRP_ACCOUNT));
    // oxlint-disable-next-line eslint/no-use-before-define -- run once the sandbox exists, as it starts.
    await terrarium.publishLexicons(ATGRP_ACCOUNT.name, atgrpLexicons);
  };

  /** Everything the sandbox started, stopped once, however often it's asked. */
  const dispose = once(async () => {
    lifecycle = "disposing";
    openLogs.delete(events);
    note({
      kind: "lifecycle",
      from: "terrarium",
      data: { state: "stopping" }
    });
    // Its subscribers are told first, as a server's clients are when it goes.
    jetstream.close();
    // Given up on rather than waited out: a reference PDS may be a minute from ready.
    stopping.abort(new Error("the sandbox was disposed before it was ready."));
    await Promise.allSettled(underway);

    /** What wouldn't stop, and why. Everything else is let go of first: one that won't mustn't leave the rest running, or a port listening that keeps the process from ever exiting. */
    const failures: Error[] = [];

    await Promise.all(
      [...engines.values()].map(async (hosted) => {
        const { engine } = hosted;

        become(hosted, { state: "stopping" });

        try {
          await engine.dispose();
          become(hosted, { state: "stopped" });
          note({
            kind: "lifecycle",
            from: engine.component,
            data: { state: "stopped" }
          });
        } catch (error) {
          const message = `${engine.component} didn't stop cleanly: ${error instanceof Error ? error.message : String(error)}`;

          failures.push(new Error(message, { cause: error }));
          note({
            kind: "lifecycle",
            from: engine.component,
            failed: true,
            data: { state: "stopped", message }
          });
        }
      })
    );
    engines.clear();
    // Saves of what was made as it was disposed.
    await Promise.allSettled(underway);
    // Closing a listener never fails.
    await Promise.all(
      [...references.values()].map(async (starting) =>
        (await starting.catch(() => undefined))?.api.close()
      )
    );
    lifecycle = "disposed";
    note({
      kind: "lifecycle",
      from: "terrarium",
      data: { state: "stopped" }
    });
    directory.dispose();

    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        `The sandbox was disposed, but ${failures.map(({ message }) => message).join("; ")}`
      );
    }
  });

  const terrarium: Terrarium = {
    plcUrl: `https://${PLC_HOST}`,
    jetstreamUrl: JETSTREAM_URL,
    ...(local && { local }),
    jetstream,
    events,
    owns,
    // Asked of every request an interceptor sees, so it looks without building a list of every runtime each time.
    internal(url) {
      const { origin } = new URL(url);

      for (const {
        engine: { runtime }
      } of engines.values()) {
        if (runtime === origin) {
          return true;
        }
      }

      for (const { engine } of groupHosts.values()) {
        if (engine.runtimes.includes(origin)) {
          return true;
        }
      }

      return false;
    },
    hosts: () => [
      ...new Set([
        ...[...engines.keys()].filter((at) => crashOf(at) === undefined),
        ...mounted.keys()
      ])
    ],
    mount(appHost, handler) {
      alive(`mount ${appHost}`);

      if (!isSandboxHost(appHost)) {
        throw new Error(
          `Apps mount at .test or .internal hosts, which can't exist outside the sandbox: ${appHost} could.`
        );
      }

      mounted.set(appHost, handler);

      return undoing(() => {
        if (mounted.get(appHost) === handler) {
          mounted.delete(appHost);
        }
      });
    },
    async fetch(input, options) {
      const { from, ...init } = options ?? {};
      // A request with nothing to change is handed on as it is: making another of it would take its body.
      const request =
        input instanceof Request && Object.keys(init).length === 0
          ? input
          : new Request(input, init);

      // Still owned once it's disposed, so a request to it is told why it isn't answered, rather than sent to the network.
      alive(`answer ${request.method} ${request.url}`);

      return route(request, from);
    },
    handler(at) {
      const service = new URL(typeof at === "string" ? at : at.endpoint);

      return async (pathname, init) =>
        terrarium.fetch(new URL(pathname, service), init);
    },
    connect,
    accounts: () => stored.map(publicView),
    account(name) {
      const found = stored.find((account) => account.name === name);

      return found && publicView(found);
    },
    referencePdses: () =>
      [...storedReferences.keys()]
        .filter((name) => crashOf(referencePdsNames(name).host) === undefined)
        .map(referenceView),
    async startReferencePds(name = DEFAULT_REFERENCE_PDS) {
      alive(`start the reference PDS ${name}`);
      await referencePds(name);

      return referenceView(name);
    },
    async createAccount({
      name,
      handle,
      password = DEFAULT_PASSWORD,
      pds,
      engine: on = pds === undefined ? "cirrus" : "reference"
    }) {
      alive(`make ${name}`);
      // Where it's listed, and the port it's given, are this call's turn, whichever account asked for meanwhile is ready first.
      asked += 1;

      const turn = asked;

      v.parse(nameSchema, name);

      if (on === "cirrus" && pds !== undefined) {
        throw new Error(
          `${name} can't be on Cirrus and on the reference PDS ${pds}: a pds names a reference PDS, so leave out engine, or make it "reference".`
        );
      }

      /** The reference PDS it's on, if it's on one. */
      const onPds =
        on === "reference"
          ? v.parse(nameSchema, pds ?? DEFAULT_REFERENCE_PDS)
          : undefined;
      /** Every account there is or is being made, whose names and handles are taken. */
      const taken = [...stored, ...making];

      if (taken.some((account) => account.name === name)) {
        throw new Error(`There's already an account called ${name}.`);
      }

      /** Every reference PDS there is or is starting, whose names and handle domains are taken. */
      const pdses = new Set([...storedReferences.keys(), ...references.keys()]);

      if (pdses.has(name)) {
        throw new Error(
          `${name} is a reference PDS's name, at https://${referencePdsNames(name).host}: accounts and reference PDSes share names, since a Cirrus account's PDS is at https://<name>.${PDS_DOMAIN}.`
        );
      }

      const accountHandle = v.parse(
        handleSchema,
        handle ??
          `${name}.${onPds === undefined ? "test" : referencePdsNames(onPds).handleDomain}`
      );
      const holder = taken.find((account) => account.handle === accountHandle);

      if (holder) {
        throw new Error(
          `${holder.name} already has the handle ${accountHandle}.`
        );
      }

      /** Another reference PDS whose domain the handle is under, which vouches for every handle there itself. */
      const vouching = [...pdses]
        .filter((each) => each !== onPds)
        .map((each) => referencePdsNames(each))
        .find(
          ({ handleDomain }) =>
            accountHandle === handleDomain ||
            accountHandle.endsWith(`.${handleDomain}`)
        );

      if (vouching) {
        throw new Error(
          `${accountHandle} is under ${vouching.handleDomain}, which the reference PDS at https://${vouching.host} vouches for itself: make the account there, or give it a handle elsewhere.`
        );
      }

      const claim = { name, handle: accountHandle, pds: onPds };
      /** Its PDS's port, once it's given one of its own. */
      let port: number | undefined;

      making.push(claim);

      try {
        if (onPds !== undefined) {
          const { host: at, handleDomain } = referencePdsNames(onPds);

          // A reference PDS checks a handle resolves to the account before it takes it, which only one under its own domain can before the account exists.
          if (!accountHandle.endsWith(`.${handleDomain}`)) {
            throw new Error(
              `An account on the reference PDS ${onPds} has a handle under .${handleDomain}, which that PDS vouches for itself: ${accountHandle} isn't one.`
            );
          }

          const engine = await referencePds(onPds);
          const created = await engine.fetch(
            new Request(`https://${at}/xrpc/com.atproto.server.createAccount`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                handle: accountHandle,
                email: `${name}@${PDS_DOMAIN}`,
                password
              })
            })
          );

          if (!created.ok) {
            const why = await created.text();

            // Nothing in the sandbox has the handle, or it would have been refused above.
            throw new Error(
              dir !== undefined && why.includes("Handle already taken")
                ? `The reference PDS ${onPds} already has an account at ${accountHandle} that isn't in ${String(stateFile)}: someone signed up there through an app, or a sandbox was stopped while it was making it. Give this one another name or handle, or delete ${dir} to start the whole sandbox afresh.`
                : `The reference PDS ${onPds} refused ${name}: ${inert(why)}`
            );
          }

          const account: StoredAccount = {
            name,
            did: v.parse(createdSchema, await created.json()).did,
            handle: accountHandle,
            endpoint: `https://${at}`,
            port: storedReferences.get(onPds)?.port ?? 0,
            password,
            engine: "reference"
          };

          inTurn(stored, account, turn);
          await save();

          return publicView(account);
        }

        const storage = storageOf(name);

        // An account is on its PDS before it's in the state file, so a kill in between leaves the one without the other.
        if (storage !== undefined && existsSync(storage)) {
          throw new Error(
            `${storage} has data of an account called ${name} that isn't in ${String(stateFile)}: a sandbox was stopped while it was making it, or that file was deleted or put back from before it. Its keys are gone, so it can't be used, and another can't be made over it: delete that directory to make ${name} afresh.`
          );
        }

        if (groupHosts.has(name)) {
          throw new Error(
            `${name} is a group host's name, at https://${name}.${PDS_DOMAIN}, where the account's PDS would be.`
          );
        }

        // Taken before anything here waits, so an account asked for meanwhile is given the next.
        port = newPdsPort();
        reserved.add(port);

        const endpoint = `https://${name}.${PDS_DOMAIN}`;
        const signingKey = await newKey();
        const rotationKey = await newKey();
        const kemKey = await newKemKey();
        const genesis = await signOperation(
          {
            type: "plc_operation",
            prev: null,
            alsoKnownAs: [`at://${accountHandle}`],
            rotationKeys: [
              await (await keyFrom(rotationKey)).exportPublicKey("did")
            ],
            verificationMethods: {
              atproto: await (await keyFrom(signingKey)).exportPublicKey("did"),
              atproto_kem: await (
                await kemKeyFrom(kemKey)
              ).exportPublicKey("did")
            },
            services: {
              atproto_pds: { type: "AtprotoPersonalDataServer", endpoint }
            }
          },
          await keyFrom(rotationKey)
        );
        const did = await deriveDidFromGenesisOp(genesis);
        const registered = await plc.fetch(
          new Request(`https://${PLC_HOST}/${did}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(genesis)
          })
        );

        if (!registered.ok) {
          throw new Error(
            `The PLC directory refused ${did}: ${inert(await registered.text())}`
          );
        }

        const account: StoredAccount = {
          name,
          did,
          handle: accountHandle,
          endpoint,
          port,
          password,
          signingKey,
          rotationKey,
          kemKey
        };

        await track(startNew(account));
        inTurn(stored, account, turn);
        await save();

        return publicView(account);
      } finally {
        making.splice(making.indexOf(claim), 1);

        if (port !== undefined) {
          reserved.delete(port);
        }
      }
    },
    async seed(name, records) {
      alive(`seed ${name}'s repo`);

      const account = stored.find((candidate) => candidate.name === name);
      const engine = account && engineAt(new URL(account.endpoint).host);

      if (!account || !engine) {
        throw new Error(`There's no account called ${name}.`);
      }

      const seeded: Seeded[] = [];
      const existing = await existingKeys(
        engine,
        account,
        keyedCollections(records)
      );
      const authorization = await engine.authorization(account);
      /** One batch of the seed, in one commit. */
      const write = async (batch: typeof records): Promise<Seeded[]> => {
        const response = await engine.fetch(
          new Request(`${account.endpoint}/xrpc/com.atproto.repo.applyWrites`, {
            method: "POST",
            headers: {
              authorization,
              "content-type": "application/json"
            },
            body: JSON.stringify({
              repo: account.did,
              writes: seedWrites(batch, existing)
            })
          })
        );

        if (!response.ok) {
          throw new Error(
            `${account.handle}'s PDS refused the seed: ${inert(await response.text())}`
          );
        }

        return v.parse(appliedSchema, await response.json()).results;
      };

      for (let at = 0; at < records.length; at += BATCH) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- the batches go in order, each a commit on the one before, and stop at the first the PDS refuses.
        seeded.push(...(await write(records.slice(at, at + BATCH))));
      }

      return seeded;
    },
    async seedGroup(name, records) {
      alive(`seed ${name}'s repo`);
      needGroupHost();

      const group = storedGroup(name);
      const { client } = hostOfGroup(group);
      const existing = await existingKeys(
        client,
        { endpoint: client.host, did: group.did },
        keyedCollections(records)
      );
      const collections = [
        ...new Set(records.map(({ collection }) => collection))
      ];

      if (collections.length === 0) {
        return [];
      }

      // As the founder's app writes it as the group: signed in over the host's OAuth for these collections alone.
      await using session = await groupSession(
        client,
        person(group.founder),
        group.did,
        ["atproto", ...collections.map((each) => `repo:${each}`)].join(" ")
      );
      const seeded: Seeded[] = [];

      for (let at = 0; at < records.length; at += BATCH) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- the batches go in order, each a commit on the one before, and stop at the first the host refuses.
        const response = await session.call("com.atproto.repo.applyWrites", {
          repo: group.did,
          writes: seedWrites(records.slice(at, at + BATCH), existing)
        });

        if (!response.ok) {
          throw new Error(
            // oxlint-disable-next-line eslint/no-await-in-loop -- the refusal ends the loop.
            `The group host refused ${group.handle}'s seed: ${inert(await response.text())}`
          );
        }

        // oxlint-disable-next-line eslint/no-await-in-loop -- the batch just written.
        seeded.push(...v.parse(appliedSchema, await response.json()).results);
      }

      return seeded;
    },
    async publishLexicons(name, lexicons) {
      alive(`publish lexicons from ${name}`);

      const account = stored.find((candidate) => candidate.name === name);

      if (!account) {
        throw new Error(`There's no account called ${name}.`);
      }

      const documents = lexicons.map((lexicon) =>
        v.parse(lexiconSchema, lexicon)
      );
      const authorities = new Set(
        documents.map(({ id }) => lexiconAuthority(id).toLowerCase())
      );

      for (const authority of authorities) {
        const publisher = lexiconPublisher(authority);
        const holder = stored.find(({ did }) => did === publisher);

        if (holder && holder !== account) {
          throw new Error(
            `${holder.name} already publishes ${authority}'s lexicons, and a domain's _lexicon record names one DID.`
          );
        }
      }

      const seeded = await terrarium.seed(
        name,
        documents.map((lexicon) => ({
          collection: LEXICON_COLLECTION,
          rkey: lexicon.id,
          record: lexicon
        }))
      );

      // Only once they're there, so a lookup never names a DID that hasn't got them.
      state.lexicons = {
        ...state.lexicons,
        ...Object.fromEntries(
          [...authorities].map((each) => [each, account.did])
        )
      };
      await save();

      return seeded;
    },
    get groupHost() {
      return [...groupHosts.values()][0]?.client.host;
    },
    groups: () => storedGroups.map(groupOf),
    group(name) {
      const found = storedGroups.find((group) => group.name === name);

      return found && groupOf(found);
    },
    async createGroup({
      name,
      founder,
      displayName = name,
      description,
      joinPolicy,
      roles,
      members = {},
      host: hostName
    }) {
      alive(`make the group ${name}`);
      // Where it's listed is this call's turn, whichever group asked for meanwhile is made first.
      asked += 1;

      const turn = asked;
      const on = groupHostOf(hostName);
      v.parse(nameSchema, name);

      if (
        makingGroups.has(name) ||
        storedGroups.some((group) => group.name === name)
      ) {
        throw new Error(`There's already a group called ${name}.`);
      }

      // Everyone it names, before the host is asked for anything: it can't be unmade there.
      for (const each of [founder, ...Object.keys(members)]) {
        person(each);
      }

      const handle = `${name}.${on.names.handleDomain}`;
      let group: v.InferOutput<typeof storedGroupSchema>;

      makingGroups.add(name);

      try {
        const { did } = await createOnHost(on.client, person(founder), {
          handle,
          displayName,
          description,
          joinPolicy,
          roles
        });

        group = { name, did, handle, founder, host: on.name };
        // Kept as soon as the host has it, so the sandbox's state never lacks a group its PLC directory and host know.
        inTurn(storedGroups, group, turn);
      } finally {
        makingGroups.delete(name);
      }

      await save();

      // The founder's side of their membership, as the app they made it with writes it.
      await confirm(on.client, person(founder), group.did);

      for (const [member, memberRoles] of Object.entries(members)) {
        if (member === founder) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- each member's writes as the group are one commit after another's.
          await terrarium.admit(name, member, ["admin", ...memberRoles]);
        } else if (joinPolicy === "invite") {
          // An invite-only group takes only those it invites: the founder's app invites them, and theirs redeems it, as the host asks, before their roles are given.
          // oxlint-disable-next-line eslint/no-await-in-loop -- likewise.
          const invited = await terrarium.invite(name, member);
          // oxlint-disable-next-line eslint/no-await-in-loop -- likewise.
          await requestJoin(on.client, person(member), group.did, invited);
          // oxlint-disable-next-line eslint/no-await-in-loop -- likewise.
          await terrarium.admit(name, member, memberRoles);
        } else {
          // Only their request, which the group's write admits: their own side is their app's to write, once they're in.
          // oxlint-disable-next-line eslint/no-await-in-loop -- likewise.
          await requestJoin(on.client, person(member), group.did);
          // oxlint-disable-next-line eslint/no-await-in-loop -- likewise.
          await terrarium.admit(name, member, memberRoles);
        }
      }

      return groupOf(group);
    },
    async invite(name, account, options) {
      alive(`invite ${account} to ${name}`);
      needGroupHost();

      const group = storedGroup(name);
      const { client } = hostOfGroup(group);

      return inviteToGroup(
        client,
        person(group.founder),
        group.did,
        person(account).did,
        options
      );
    },
    async joinGroup(name, account, invited) {
      alive(`have ${account} join ${name}`);
      needGroupHost();

      const group = storedGroup(name);
      const { client } = hostOfGroup(group);
      const member = person(account);
      const status = await requestJoin(client, member, group.did, invited);

      if (status === "admitted") {
        await confirm(client, member, group.did);
      }

      return status;
    },
    async admit(name, account, roles = []) {
      alive(`admit ${account} to ${name}`);
      needGroupHost();

      const group = storedGroup(name);
      const { client } = hostOfGroup(group);
      const member = person(account);

      await admitToGroup(
        client,
        person(group.founder),
        group.did,
        member.did,
        roles
      );
    },
    async confirmMembership(name, account) {
      alive(`confirm ${account}'s membership of ${name}`);
      needGroupHost();

      const group = storedGroup(name);
      const { client } = hostOfGroup(group);

      await confirm(client, person(account), group.did);
    },
    dispose,
    [Symbol.asyncDispose]: dispose
  };

  const groupHostConfigs = groupHost === undefined ? [] : [groupHost].flat();

  // Everything at once, since none needs another to start: the PLC directory each needs is already up, and each PDS's port is in the state file, each reference PDS's too. Atmosphere Groups' lexicons wait for `atgrp`'s PDS only. If one can't start, the rest finish starting and are stopped with the sandbox.
  {
    await using startup = new AsyncDisposableStack();

    startup.defer(dispose);

    const names = groupHostNamesOf(groupHostConfigs);
    const starting = new Map(
      stored.map((account) => [account.name, start(account)])
    );

    await together([
      ...starting.values(),
      // Every reference PDS, the starts of the accounts on one waiting on the same start: one with none of the sandbox's accounts too, such as one an app signs people up on.
      ...[...storedReferences.keys()].map(async (name) => {
        await referencePds(name);
      }),
      ...groupHostConfigs.map(async (config, at) =>
        startGroupHostNamed(config, names[at] ?? DEFAULT_GROUP_HOST)
      ),
      ...(groupHostConfigs.length > 0
        ? [publishGroupLexicons(starting.get(ATGRP_ACCOUNT.name))]
        : [])
    ]);

    // In the order they were given, whichever was ready first: the first is the one a group is made on when it names none, and `groupHost`.
    for (const name of names) {
      const running = groupHosts.get(name);

      if (running) {
        groupHosts.delete(name);
        groupHosts.set(name, running);
      }
    }

    // Started: disposing of it is the caller's now.
    startup.move();
    unmade.move();
  }

  lifecycle = "ready";
  note({ kind: "lifecycle", from: "terrarium", data: { state: "ready" } });
  openLogs.add(events);

  return terrarium;
};
