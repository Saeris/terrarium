import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  defs,
  deriveDidFromGenesisOp,
  normalizeOp,
  signOperation
} from "@atcute/did-plc";
import * as v from "valibot";
import { control } from "./control";
import { startCirrus } from "./engines/cirrus";
import {
  freePort,
  REFERENCE_HANDLE_DOMAIN,
  REFERENCE_HOST,
  startReference
} from "./engines/reference";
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
import {
  accept,
  createJetstream,
  type Jetstream,
  type JetstreamConnection
} from "./jetstream";
import { kemKeyFrom, keyFrom, newKemKey, newKey } from "./keys";
import { createPlc } from "./plc";
import { serve, type Listening } from "./serve";

/**
 * The sandbox: a PLC directory, one Cirrus PDS per account, and a Jetstream fed by their firehoses, answering at the addresses the network uses. `plc.directory` is its PLC directory, Bluesky's Jetstream hosts are its Jetstream, and each account's DID document names its PDS at `https://<name>.terrarium.test`. A client under test keeps its real configuration; an interceptor (`./msw`, `./playwright`, or Miniflare's outbound service) hands `fetch` whatever `owns` says is Terrarium's.
 *
 * Accounts are made on demand (`createAccount`), each a real did:plc on its own PDS, and seeded with records (`seed`). With a directory, all of it survives a restart: same DIDs, same keys, same records. Jetstream's history doesn't: it starts empty, as a real one would for a client that's been away longer than its retention.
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

/** Which PDS an account is on: its own Cirrus, or the reference PDS every account on it shares. */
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

/** What the reference PDS keeps secret, and the port it listens on, so a restart keeps every account on it. */
const referenceSchema = v.object({
  jwtSecret: v.string(),
  adminPassword: v.string(),
  rotationKey: v.string(),
  port: v.number()
});

/** The state file's version: identities made by an earlier one name other addresses, so they're started afresh rather than migrated. */
const VERSION = 2;

const stateSchema = v.object({
  version: v.literal(VERSION),
  accounts: v.array(storedAccountSchema),
  reference: v.optional(referenceSchema),
  /** Which DID publishes each domain's lexicons, as its `_lexicon` TXT record would say. */
  lexicons: v.optional(v.record(v.string(), v.string()))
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
  /** Open its firehose. */
  upgrade(url: string): Promise<FirehoseSocket>;
  /** The `authorization` header that writes to an account's repo, for seeding. */
  authorization(account: StoredAccount): Promise<string>;
  /** Where it really runs: Terrarium's own traffic, which an interceptor in this process must let through. */
  readonly runtime: string;
  dispose(): Promise<void>;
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
  /** The PDS's URL, as its DID document names it. */
  readonly endpoint: string;
  /** The same PDS on a local port, when the sandbox runs as a server: for clients nothing intercepts, such as `curl`. */
  readonly local?: string;
  readonly password: string;
}

export interface TerrariumOptions {
  /** Where to keep accounts, the PLC log and each PDS's data. In memory when left out. */
  readonly dir?: string;
  /** The host the local ports are on, when listening. */
  readonly host?: string;
  readonly ports?: {
    readonly plc: number;
    readonly jetstream: number;
    readonly pds: number;
  };
  /** Have each PDS answer on its own port too, for clients outside this process that nothing intercepts. */
  readonly listen?: boolean;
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

export interface Terrarium {
  /** The PLC directory: `https://plc.directory`, as clients already have it. */
  readonly plcUrl: string;
  /** Where to subscribe to Jetstream: one of Bluesky's own addresses, as clients already have it. */
  readonly jetstreamUrl: string;
  /** The local ports, when listening: for clients nothing intercepts. */
  readonly local?: { readonly plc: string; readonly jetstream: string };
  /** Jetstream itself, for subscribing in-process and for switching its faults on and off. */
  readonly jetstream: Jetstream;
  /** Whether a request to this URL is Terrarium's to answer. What an interceptor asks before handing a request over. */
  owns(url: string | URL): boolean;
  /** Whether a request is Terrarium's own traffic, to the processes behind its PDSes, which an interceptor in the same process must let through untouched. Mock Service Worker's lifecycle events still report it, so a test counting its app's requests leaves these out. */
  internal(url: string | URL): boolean;
  /**
   * Put an app inside the sandbox at a `.test` or `.internal` host (`.internal` for an OAuth client, which atproto's OAuth libraries refuse to be at `.test`), so everything else there can reach it: a PDS fetching its OAuth client metadata or a page following a redirect back to it. Returns how to take it away again.
   *
   *     terrarium.mount("app.example.test", (request) => miniflare.dispatchFetch(request));
   */
  mount(
    host: string,
    handler: (request: Request) => Promise<Response>
  ): () => void;
  /** Any request to any service in the sandbox, routed by its host. Anything else is refused, never sent to the network. */
  fetch(request: Request): Promise<Response>;
  /** A WebSocket to Jetstream without a socket, for clients that take a `connect` function. */
  connect(url: string): SocketLike;
  accounts(): readonly Account[];
  account(name: string): Account | undefined;
  createAccount(account: NewAccount): Promise<Account>;
  /** Write records to an account's repo, as the account. A record whose `rkey` is already there is replaced. */
  seed(name: string, records: readonly SeedRecord[]): Promise<Seeded[]>;
  /**
   * Publish lexicons from an account, as the network finds them: each a `com.atproto.lexicon.schema` record in its repo, under the lexicon's NSID, and its domain's `_lexicon` TXT record naming the account's DID, over DNS-over-HTTPS and through a preloaded process's `node:dns`. What a PDS needs of a space type's lexicon to show its title when an app asks for it, and to grant its declared collections to a scope that names none. A lexicon already there is replaced.
   *
   * A domain's lexicons are one account's: `com.example.room` and `com.example.note` are both `example.com`'s, and `com.example.chat.message` is `chat.example.com`'s.
   */
  publishLexicons(
    name: string,
    lexicons: readonly LexiconDocument[]
  ): Promise<Seeded[]>;
  /** Stop every PDS and let go of every port. Not something to wait for on Ctrl+C while a Cirrus account is running: Miniflare ends the process itself on SIGINT, SIGTERM and SIGHUP, as the README says under "Without an interceptor". */
  dispose(): Promise<void>;
}

/** The most writes one `applyWrites` takes. */
const BATCH = 200;

const appliedSchema = v.object({
  results: v.array(v.object({ uri: v.string(), cid: v.string() }))
});

const listedSchema = v.object({
  cursor: v.optional(v.string()),
  records: v.array(v.object({ uri: v.string() }))
});

/** Which of these collections' records the account already has, as `collection/rkey`, so a seed knows what it replaces. */
const existingKeys = async (
  engine: Engine,
  account: StoredAccount,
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

const readState = async (file: string): Promise<State> => {
  const text = await readFile(file, "utf8").catch(() => undefined);

  if (text === undefined) {
    return { version: VERSION, accounts: [] };
  }

  const state: unknown = JSON.parse(text);
  const parsed = v.safeParse(stateSchema, state);

  if (!parsed.success) {
    throw new Error(
      `${file} was made by an older Terrarium, whose accounts name other addresses. Delete its directory and start again.`
    );
  }

  return parsed.output;
};

const sessionSchema = v.object({ accessJwt: v.string() });
const createdSchema = v.object({ did: v.string() });

/** The reference PDS as an engine: one process for every account on it. Writes are made as the account, signed in with its password, since the reference PDS has no bearer token of its own for that. */
const referenceEngine = async (
  ...options: Parameters<typeof startReference>
): Promise<Engine> => {
  const engine = await startReference(...options);

  return {
    ...engine,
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
          `${account.handle} couldn't sign in on the reference PDS: ${await response.text()}`
        );
      }

      return `Bearer ${v.parse(sessionSchema, await response.json()).accessJwt}`;
    }
  };
};

export const createTerrarium = async ({
  dir,
  host = DEFAULT_HOST,
  ports = DEFAULT_PORTS,
  listen = false
}: TerrariumOptions = {}): Promise<Terrarium> => {
  const stateFile = dir && join(dir, "terrarium.json");

  if (dir) {
    await mkdir(dir, { recursive: true });
  }

  const plc = await createPlc(dir ? { file: join(dir, "plc.json") } : {});
  const state: State = stateFile
    ? await readState(stateFile)
    : { version: VERSION, accounts: [] };
  const stored: StoredAccount[] = state.accounts;
  /** Each account's PDS, by the host its DID document names. The reference PDS is one, at one host, for every account on it. */
  const engines = new Map<string, Engine>();
  /** The reference PDS, once an account needs it, and the private control API its interception forwards the sandbox's addresses to. */
  let reference: Promise<{ engine: Engine; api: Listening }> | undefined;
  /** Apps put inside the sandbox, by host. */
  const mounted = new Map<string, (request: Request) => Promise<Response>>();
  const jetstream = createJetstream();
  const local = listen
    ? {
        plc: `http://${host}:${String(ports.plc)}`,
        jetstream: `ws://${host}:${String(ports.jetstream)}/subscribe`
      }
    : undefined;
  let disposed = false;

  const localOf = (account: StoredAccount): string | undefined =>
    listen ? `http://${host}:${String(account.port)}` : undefined;

  const publicView = (account: StoredAccount): Account => {
    const alias = localOf(account);

    return {
      name: account.name,
      did: account.did,
      handle: account.handle,
      engine: account.engine ?? "cirrus",
      endpoint: account.endpoint,
      ...(alias !== undefined && { local: alias }),
      password: account.password
    };
  };

  /** Feed a PDS's firehose to Jetstream, and pick it up again if it drops, for as long as the sandbox runs. */
  const follow = async (engine: Engine, endpoint: string): Promise<void> => {
    const socket = await engine.upgrade(
      `${endpoint}/xrpc/com.atproto.sync.subscribeRepos`
    );

    socket.addEventListener("message", ({ data }) => {
      // An ArrayBuffer from workerd, a Buffer from `ws`.
      if (data instanceof ArrayBuffer || data instanceof Uint8Array) {
        jetstream.ingest(new Uint8Array(data));
      }
    });
    socket.addEventListener("close", () => {
      if (!disposed && engines.get(new URL(endpoint).host) === engine) {
        // oxlint-disable-next-line eslint/no-use-before-define -- follow and refollow call each other, so one has to come first; this runs once the firehose drops, long after both exist.
        void refollow(engine, endpoint);
      }
    });
  };

  /** Follow a PDS's firehose again after it drops. A PDS whose process has stopped can't be followed any more: that mustn't take the process holding the sandbox with it, and nothing else would say so. */
  const refollow = async (engine: Engine, endpoint: string): Promise<void> => {
    try {
      await follow(engine, endpoint);
    } catch (error) {
      if (!disposed) {
        console.error(
          `Terrarium lost ${endpoint}'s firehose and couldn't reconnect (${error instanceof Error ? error.message : String(error)}), so Jetstream no longer carries its accounts' events.`
        );
      }
    }
  };

  const save = async (): Promise<void> => {
    if (!stateFile) {
      return;
    }

    await writeFile(`${stateFile}.tmp`, JSON.stringify(state, null, 2));
    await rename(`${stateFile}.tmp`, stateFile);
  };

  const byHandle = (handle: string): StoredAccount | undefined =>
    stored.find((account) => account.handle === handle.toLowerCase());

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
      (doh !== undefined && byHandle(doh) !== undefined) ||
      (authority !== undefined && lexiconPublisher(authority) !== undefined) ||
      // An account at a real domain owns that domain's handle lookup, and only that.
      (isWellKnownDid(url) && byHandle(url.hostname) !== undefined)
    );
  };

  /** An account's `app.bsky.actor.profile`, for the AppView to show. */
  const profileOf = async (
    account: StoredAccount
  ): Promise<Profile | undefined> => {
    const engine = engines.get(new URL(account.endpoint).host);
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
    () => stored,
    async (request) => plc.fetch(request)
  );

  const images = cdn(async (did, cid) => {
    const account = stored.find((candidate) => candidate.did === did);
    const engine = account && engines.get(new URL(account.endpoint).host);

    if (!account || !engine) {
      return undefined;
    }

    return engine.fetch(
      new Request(
        `${account.endpoint}/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(did)}&cid=${encodeURIComponent(cid)}`
      )
    );
  });

  const route = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);

    if (
      url.hostname === PLC_HOST ||
      (local !== undefined && url.origin === local.plc)
    ) {
      return plc.fetch(request);
    }

    if (isJetstream(url)) {
      return new Response("Jetstream speaks WebSocket.", { status: 426 });
    }

    if (APPVIEW_HOSTS.has(url.hostname)) {
      return bluesky(request);
    }

    if (SLINGSHOT_HOSTS.has(url.hostname)) {
      return microcosm(request);
    }

    if (url.hostname === CDN_HOST) {
      return images(request);
    }

    const engine = engines.get(url.host);

    if (engine) {
      return engine.fetch(request);
    }

    const app = mounted.get(url.host);

    if (app) {
      return app(request);
    }

    const handled = byHandle(url.hostname);

    if (handled && isWellKnownDid(url)) {
      return new Response(handled.did, {
        headers: { "content-type": "text/plain" }
      });
    }

    const doh = dohHandle(url);

    if (doh !== undefined) {
      return dohAnswer(`_atproto.${doh}`, byHandle(doh)?.did);
    }

    const authority = dohLexicon(url);

    if (authority !== undefined) {
      return dohAnswer(`_lexicon.${authority}`, lexiconPublisher(authority));
    }

    return new Response(`Terrarium has no service at ${url.origin}.`, {
      status: 502
    });
  };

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
        `The PLC directory refused ${account.did}'s #atproto_kem key: ${await published.text()}`
      );
    }

    return kemKey;
  };

  /** The next port from `ports.pds` that no PDS has: one more than the last Cirrus account's, past the reference PDS's. */
  const nextPdsPort = (): number => {
    let port =
      Math.max(
        ports.pds - 1,
        ...stored
          .filter((account) => account.engine !== "reference")
          .map((account) => account.port)
      ) + 1;

    while (port === state.reference?.port) {
      port += 1;
    }

    return port;
  };

  /** The reference PDS, started the first time an account needs it. Its interception reaches the sandbox through a control API of its own on a loopback port, so it works whether or not this sandbox is listening. */
  const startReferencePds = async (): Promise<{
    engine: Engine;
    api: Listening;
  }> => {
    if (!state.reference) {
      state.reference = {
        jwtSecret: randomBytes(32).toString("hex"),
        adminPassword: randomBytes(16).toString("hex"),
        rotationKey: await newKey(),
        // Among the PDS ports, as a Cirrus account's is, when the sandbox answers on its ports; otherwise on any, as Miniflare picks a Cirrus's.
        port: listen ? nextPdsPort() : await freePort()
      };
      await save();
    }

    const { port, ...secrets } = state.reference;
    // oxlint-disable-next-line eslint/no-use-before-define -- the sandbox's own API is built from these functions, and starts the reference PDS only once it exists.
    const api = await serve(control(terrarium), {
      host: "127.0.0.1",
      port: await freePort()
    });
    const engine = await referenceEngine({
      secrets,
      // Where the sandbox's other local ports are, as its Cirrus accounts' are: nowhere but this machine unless it's serving a LAN.
      host: listen ? host : DEFAULT_HOST,
      port,
      control: api.url,
      dir: dir === undefined ? undefined : resolve(dir, "reference")
    }).catch(async (error: unknown) => {
      await api.close();
      throw error;
    });

    engines.set(REFERENCE_HOST, engine);
    await follow(engine, `https://${REFERENCE_HOST}`);

    return { engine, api };
  };

  const referencePds = async (): Promise<Engine> => {
    reference ??= startReferencePds();

    try {
      return (await reference).engine;
    } catch (error) {
      // Not left broken: the next account to need it tries again.
      reference = undefined;
      throw error;
    }
  };

  const start = async (account: StoredAccount): Promise<void> => {
    if (account.engine === "reference") {
      await referencePds();

      return;
    }

    const endpoint = new URL(account.endpoint);

    if (account.kemKey === undefined) {
      account.kemKey = await publishKemKey(account);
      await save();
    }

    const cirrus = await startCirrus({
      account: {
        did: account.did,
        handle: account.handle,
        hostname: endpoint.host,
        password: account.password,
        signingKey: account.signingKey,
        kemKey: account.kemKey
      },
      ...(dir && { persist: resolve(dir, "pds", account.name) }),
      outbound: route,
      ...(listen && { listen: { host, port: account.port } })
    });
    const engine: Engine = {
      ...cirrus,
      // Cirrus takes a bearer token for writes outside OAuth, which nothing outside this process holds.
      // oxlint-disable-next-line unicorn/no-useless-promise-resolve-reject -- `promise-function-async` wants `async` here and `require-await` then wants a promise returned: the token is already at hand.
      authorization: async () => Promise.resolve(`Bearer ${cirrus.authToken}`)
    };

    engines.set(endpoint.host, engine);
    await follow(engine, endpoint.origin);
  };

  const connect = (url: string): SocketLike => {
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
        closed = true;
        socket.onerror?.();
        socket.onclose?.({ code: 1006, reason: "" });

        return;
      }

      socket.onopen?.();
    });

    return socket;
  };

  const terrarium: Terrarium = {
    plcUrl: `https://${PLC_HOST}`,
    jetstreamUrl: JETSTREAM_URL,
    ...(local && { local }),
    jetstream,
    owns,
    internal: (url) =>
      [...engines.values()].some(
        (engine) => new URL(url).origin === engine.runtime
      ),
    mount(appHost, handler) {
      if (!isSandboxHost(appHost)) {
        throw new Error(
          `Apps mount at .test or .internal hosts, which can't exist outside the sandbox: ${appHost} could.`
        );
      }

      mounted.set(appHost, handler);

      return () => {
        if (mounted.get(appHost) === handler) {
          mounted.delete(appHost);
        }
      };
    },
    fetch: route,
    connect,
    accounts: () => stored.map(publicView),
    account(name) {
      const found = stored.find((account) => account.name === name);

      return found && publicView(found);
    },
    async createAccount({
      name,
      handle,
      password = DEFAULT_PASSWORD,
      engine: on = "cirrus"
    }) {
      v.parse(nameSchema, name);

      if (stored.some((account) => account.name === name)) {
        throw new Error(`There's already an account called ${name}.`);
      }

      const accountHandle = v.parse(
        handleSchema,
        handle ??
          `${name}.${on === "reference" ? REFERENCE_HANDLE_DOMAIN : "test"}`
      );
      const holder = byHandle(accountHandle);

      if (holder) {
        throw new Error(
          `${holder.name} already has the handle ${accountHandle}.`
        );
      }

      if (on === "reference") {
        // The reference PDS checks a handle resolves to the account before it takes it, which only one under its own domain can before the account exists.
        if (!accountHandle.endsWith(`.${REFERENCE_HANDLE_DOMAIN}`)) {
          throw new Error(
            `An account on the reference PDS has a handle under .${REFERENCE_HANDLE_DOMAIN}, which that PDS vouches for itself: ${accountHandle} isn't one.`
          );
        }

        const pds = await referencePds();
        const created = await pds.fetch(
          new Request(
            `https://${REFERENCE_HOST}/xrpc/com.atproto.server.createAccount`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                handle: accountHandle,
                email: `${name}@${PDS_DOMAIN}`,
                password
              })
            }
          )
        );

        if (!created.ok) {
          throw new Error(
            `The reference PDS refused ${name}: ${await created.text()}`
          );
        }

        const account: StoredAccount = {
          name,
          did: v.parse(createdSchema, await created.json()).did,
          handle: accountHandle,
          endpoint: `https://${REFERENCE_HOST}`,
          port: state.reference?.port ?? 0,
          password,
          engine: "reference"
        };

        stored.push(account);
        await save();

        return publicView(account);
      }

      const port = nextPdsPort();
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
            atproto_kem: await (await kemKeyFrom(kemKey)).exportPublicKey("did")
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
          `The PLC directory refused ${did}: ${await registered.text()}`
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

      await start(account);
      stored.push(account);
      await save();

      return publicView(account);
    },
    async seed(name, records) {
      const account = stored.find((candidate) => candidate.name === name);
      const engine = account && engines.get(new URL(account.endpoint).host);

      if (!account || !engine) {
        throw new Error(`There's no account called ${name}.`);
      }

      const seeded: Seeded[] = [];
      const existing = await existingKeys(
        engine,
        account,
        new Set(
          records
            .filter(({ rkey }) => rkey !== undefined)
            .map(({ collection }) => collection)
        )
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
              writes: batch.map(({ collection, rkey, record }) => ({
                // A record that's already there is replaced, so a fixture can be applied again, or changed and re-applied.
                $type:
                  rkey !== undefined && existing.has(`${collection}/${rkey}`)
                    ? "com.atproto.repo.applyWrites#update"
                    : "com.atproto.repo.applyWrites#create",
                collection,
                ...(rkey !== undefined && { rkey }),
                value: { $type: collection, ...record }
              }))
            })
          })
        );

        if (!response.ok) {
          throw new Error(
            `${account.handle}'s PDS refused the seed: ${await response.text()}`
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
    async publishLexicons(name, lexicons) {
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
    async dispose() {
      disposed = true;
      await Promise.all(
        [...engines.values()].map(async (engine) => engine.dispose())
      );
      engines.clear();
      await (await reference?.catch(() => undefined))?.api.close();
    }
  };

  // One at a time: each is its own workerd.
  for (const account of stored) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each account's PDS is a workerd of its own, started one after another.
    await start(account);
  }

  return terrarium;
};
