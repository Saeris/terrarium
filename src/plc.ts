import { readFile, rename, writeFile } from "node:fs/promises";
import * as CBOR from "@atcute/cbor";
import * as CID from "@atcute/cid";
import { parseDidKey } from "@atcute/crypto";
import {
  defs,
  deriveDidFromGenesisOp,
  GenesisHashError,
  ImproperOperationError,
  InvalidSignatureError,
  LateDisputeError,
  normalizeOp,
  processIndexedEntry,
  type CompatibleOperation,
  type IndexedEntryWithSigner,
  type OperationOrTombstone
} from "@atcute/did-plc";
import * as v from "valibot";
import type { NewEvent } from "./events";

/**
 * A PLC directory: the same API as `plc.directory`, checking operations the way it does (signatures, the chain of `prev`, the DID derived from the genesis operation, which rotation keys may sign and recover, its limits on an operation's size and fields, `If-Match`), and answering in its words, so an identity made here behaves like a real one. Only on this machine, so tests can mint as many as they like without leaving DIDs on the public directory.
 *
 * Its reference is plc.directory's own code, `did-method-plc` (`@did-plc/lib` 1.0.0 and the server beside it); `plc-differential.spec.ts` sends both the same operations. Where it differs, it means to:
 *
 * - No rate limits: plc.directory takes at most 10 operations a DID an hour, 30 a day and 100 a week, but a test may make as many as it likes.
 * - A recovery is never refused for being stamped no later than the operation before it. plc.directory refuses that, which only clock skew brings about there, but operations made in-process can land in the same millisecond.
 * - No `/export/stream` WebSocket and no admin route. `/export` pages through every operation as plc.directory's does.
 * - An operation that breaks more than one rule may be refused for a different one of them than plc.directory names, as the two check in a different order: a lower-priority key's recovery after the window, say, is late here and wrongly signed there.
 */

export interface Plc {
  fetch(request: Request): Promise<Response>;
}

/** A directory in this process, which the sandbox can read without a request. */
export interface LocalPlc extends Plc {
  /** What a DID's document says now, read without a request, as `GET /<did>` would serve it: its handle (its first `at://` alias, lowercased) and its PDS's URL. Undefined for a DID the directory doesn't hold, or one tombstoned. */
  current(did: string): PlcIdentity | undefined;
}

export interface PlcIdentity {
  readonly handle?: string | undefined;
  readonly pds?: string | undefined;
}

export interface PlcOptions {
  /** A JSON file to keep the operation logs in. In memory when left out. */
  readonly file?: string;
  /** Where to tell the sandbox's event log of each operation it takes or refuses, and why. */
  readonly record?: (event: NewEvent) => void;
}

type Log = IndexedEntryWithSigner[];

/** The file: each DID's entries as `log/audit` gives them, plus who signed each, so a reload needn't re-verify them. */
const storedSchema = v.record(
  v.string(),
  v.array(
    v.intersect([
      defs.indexedEntry,
      v.object({
        allowedSigners: v.array(defs.didKeyString),
        signedBy: defs.didKeyString
      })
    ])
  )
);

const PLC_DID = /^did:plc:[a-z2-7]{24}$/;
const DID_KEY = /^did:key:z[1-9A-HJ-NP-Za-km-z]*$/;

/** Any string, as the `did:key` it ought to be: whether it is one, of a kind plc.directory takes, is checked after the operation's shape, as it does, so the refusal can name the key. */
const didKey = v.custom<`did:key:${string}`>(
  (input) => typeof input === "string"
);

/** As strict as plc.directory is about an incoming operation's shape: a legacy `create`, or a field it doesn't know, is refused. */
const incoming = v.union([
  v.strictObject({
    type: v.literal("plc_operation"),
    rotationKeys: v.array(didKey),
    verificationMethods: v.record(v.string(), didKey),
    alsoKnownAs: v.array(v.string()),
    services: v.record(
      v.string(),
      v.strictObject({ type: v.string(), endpoint: v.string() })
    ),
    prev: v.nullable(v.string()),
    sig: v.string()
  }),
  v.strictObject({
    type: v.literal("plc_tombstone"),
    prev: v.string(),
    sig: v.string()
  })
]);

/** Whether a body is an operation of the shape plc.directory takes. */
const isIncoming = (body: unknown): body is v.InferOutput<typeof incoming> =>
  v.is(incoming, body) &&
  // `v.record` would take an array as a map; plc.directory doesn't.
  (body.type === "plc_tombstone" ||
    (!Array.isArray(body.verificationMethods) &&
      !Array.isArray(body.services)));

/** The rest of what plc.directory's server holds an operation to before its rules see it, in its words, typos and all: ported from `packages/server/src/constraints.ts` of did-method-plc (github.com/did-method-plc/did-method-plc, MIT or Apache-2.0) at commit 9137bfe. */
const unfit = (op: OperationOrTombstone): string | undefined => {
  if (op.type === "plc_tombstone") {
    return undefined;
  }

  if (op.alsoKnownAs.length > 10) {
    return "To many alsoKnownAs entries (max 10)";
  }

  const seen = new Set<string>();

  for (const aka of op.alsoKnownAs) {
    if (aka.length > 258) {
      return `alsoKnownAs entry too long (max 258): ${aka}`;
    }

    if (seen.has(aka)) {
      return `duplicate alsoKnownAs entry: ${aka}`;
    }

    seen.add(aka);
  }

  if (op.rotationKeys.length > 10) {
    return "Too many rotationKey entries (max 10)";
  }

  for (const key of op.rotationKeys) {
    try {
      parseDidKey(key);
    } catch {
      return `Invalid rotationKey: ${key}`;
    }
  }

  const services = Object.entries(op.services);

  if (services.length > 10) {
    return "To many service entries (max 10)";
  }

  for (const [id, { type, endpoint }] of services) {
    if (id.length > 32) {
      return `Service id too long (max 32): ${id}`;
    }

    if (type.length > 256) {
      return "Service type too long (max 256)";
    }

    if (endpoint.length > 512) {
      return "Service endpoint too long (max 512)";
    }
  }

  const methods = Object.entries(op.verificationMethods);

  if (methods.length > 10) {
    return "Too many Verification Method entries (max 10)";
  }

  for (const [id, key] of methods) {
    if (id.length > 32) {
      return `Verification Method id too long (max 32): ${id}`;
    }

    if (key.length > 256) {
      return `Verification Method key too long (max 256): ${key}`;
    }

    if (!DID_KEY.test(key)) {
      return `Invalid verificationMethod key: ${key}`;
    }
  }

  return undefined;
};

/** How plc.directory refuses an operation filed under a DID it can't be the genesis of. */
const misfiled = async (op: OperationOrTombstone): Promise<string> =>
  op.type === "plc_operation"
    ? `Hash of genesis operation does not match DID identifier: ${await deriveDidFromGenesisOp(op)}`
    : "Operations not correctly ordered";

/** What plc.directory says when its rules (`@did-plc/lib`'s) refuse an operation. */
const refusal = async (
  error: unknown,
  op: OperationOrTombstone
): Promise<string> => {
  if (error instanceof InvalidSignatureError) {
    return `Invalid signature on op: ${JSON.stringify(op)}`;
  }

  if (error instanceof GenesisHashError) {
    return misfiled(op);
  }

  if (error instanceof LateDisputeError) {
    return `Recovery operation occurred outside of the allowed 72 hr recovery window. Time lapsed: ${String(error.lapsed)}`;
  }

  if (error instanceof ImproperOperationError) {
    return error.reason === "expected null prev on genesis op"
      ? "Improperly formatted operation, expected null prev on create: [object Object]"
      : "Operations not correctly ordered";
  }

  return error instanceof Error ? error.message : String(error);
};

/** JSON as plc.directory's server (Express) sends it. */
const json = (
  body: unknown,
  status = 200,
  headers: Record<string, string> = {}
): Response =>
  Response.json(body, {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers }
  });

const notFound = (did: string): Response =>
  json({ message: `DID not registered: ${did}` }, 404);

const CONTEXTS: Record<string, string> = {
  p256: "https://w3id.org/security/suites/ecdsa-2019/v1",
  secp256k1: "https://w3id.org/security/suites/secp256k1-2019/v1"
};

/** The JSON-LD context a key needs, if it's a kind plc.directory knows. */
const contextOf = (key: string): string | undefined => {
  try {
    return CONTEXTS[parseDidKey(key).type];
  } catch {
    return undefined;
  }
};

/** The DID document `plc.directory` serves for the latest operation. */
const documentOf = (
  did: string,
  operation: CompatibleOperation
): Record<string, unknown> => {
  const op = normalizeOp(operation);
  const keys = Object.entries(op.verificationMethods);

  return {
    "@context": [
      ...new Set([
        "https://www.w3.org/ns/did/v1",
        "https://w3id.org/security/multikey/v1",
        ...keys.flatMap(([, key]) => contextOf(key) ?? [])
      ])
    ],
    id: did,
    alsoKnownAs: op.alsoKnownAs,
    verificationMethod: keys.map(([id, key]) => ({
      id: `${did}#${id}`,
      type: "Multikey",
      controller: did,
      publicKeyMultibase: key.slice("did:key:".length)
    })),
    service: Object.entries(op.services).map(([id, service]) => ({
      id: `#${id}`,
      type: service.type,
      serviceEndpoint: service.endpoint
    }))
  };
};

export const createPlc = async ({
  file,
  record
}: PlcOptions = {}): Promise<LocalPlc> => {
  const logs = new Map<string, Log>(
    file
      ? Object.entries(
          v.parse(
            storedSchema,
            JSON.parse(await readFile(file, "utf8").catch(() => "{}"))
          )
        )
      : []
  );
  /** Every operation in the order the directory took it, which `/export` numbers from 1 as plc.directory's `seq`. */
  const accepted = [...logs.values()]
    .flat()
    .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
  let saving: Promise<void> | undefined;

  const write = async (path: string): Promise<void> => {
    await writeFile(`${path}.tmp`, JSON.stringify(Object.fromEntries(logs)));
    await rename(`${path}.tmp`, path);
  };

  /** Written whole and renamed into place, one save at a time, so a crash never leaves half a file. */
  const save = async (): Promise<void> => {
    if (!file) {
      return;
    }

    // Another save clears `saving` when it finishes; waiting for each in turn is what keeps them one at a time.
    // oxlint-disable-next-line eslint/no-unmodified-loop-condition -- `saving` is changed by the save being waited on, which this rule can't see.
    while (saving) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- saves must run one after another, never two writing the file at once.
      await saving;
    }

    saving = write(file);

    try {
      await saving;
    } finally {
      saving = undefined;
    }
  };

  const submit = async (did: string, request: Request): Promise<Response> => {
    const text = await request.text();
    let op: string | undefined;
    /** Refuse the operation, and say why, there and in the event log. */
    const refuse = (message: string, status = 400): Response => {
      record?.({
        kind: "plc",
        to: "plc",
        failed: true,
        data: { did, ...(op !== undefined && { op }), error: message }
      });

      return json({ message }, status);
    };

    // plc.directory's body parser stops at 100kb.
    if (new TextEncoder().encode(text).byteLength > 100 * 1024) {
      return refuse("request entity too large", 413);
    }

    let body: unknown;

    try {
      body = JSON.parse(text);
    } catch (error) {
      return refuse(error instanceof Error ? error.message : String(error));
    }

    const type: unknown =
      typeof body === "object" && body !== null
        ? Reflect.get(body, "type")
        : undefined;

    op = typeof type === "string" ? type : undefined;

    if (CBOR.encode(body).byteLength > 4000) {
      return refuse(
        "Operation too large (4000 bytes maximum in cbor encoding)"
      );
    }

    if (!isIncoming(body)) {
      return refuse(`Not a valid operation: ${JSON.stringify(body)}`);
    }

    const operation: OperationOrTombstone = body;
    const invalid = unfit(operation);

    if (invalid) {
      return refuse(invalid);
    }

    const before = logs.get(did);
    const canonical = (before ?? []).filter((entry) => !entry.nullified);
    const head = canonical.at(-1);
    const ifMatch = request.headers.get("if-match");

    // `If-Match` names the operation the sender built on, so an update made from a stale read is refused rather than clobbering a newer one.
    if (ifMatch !== null && !head) {
      return refuse("DID not registered", 412);
    }

    if (ifMatch !== null && ifMatch !== "*" && ifMatch !== `"${head?.cid}"`) {
      return refuse("If-Match does not match the most recent operation", 412);
    }

    // No operation can be a malformed DID's genesis.
    if (!v.is(defs.didPlcString, did)) {
      return refuse(await misfiled(operation));
    }

    let result: Awaited<ReturnType<typeof processIndexedEntry>>;

    try {
      result = await processIndexedEntry(did, canonical, {
        did,
        operation,
        cid: CID.toString(
          await CID.create(CID.CODEC_DCBOR, CBOR.encode(operation))
        ),
        nullified: false,
        createdAt: new Date().toISOString()
      });
    } catch (error) {
      return refuse(await refusal(error, operation));
    }

    // Another operation for this DID landed while this one was checked: plc.directory refuses whichever comes second rather than fork the log, in these words.
    if (logs.get(did) !== before) {
      return refuse(
        "Proposed prev does not match the most recent operation: [object Object],[object Object]",
        409
      );
    }

    const { ops, nullified } = result;

    // `ops` is the whole canonical history; what it displaced stays in the audit log, marked nullified, as on plc.directory.
    logs.set(
      did,
      [
        ...ops,
        ...(before ?? []).filter((entry) => entry.nullified),
        ...nullified.map((entry) => ({ ...entry, nullified: true }))
      ].toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))
    );
    // The one just taken, last in its history.
    accepted.push(...ops.slice(-1));
    await save();
    record?.({ kind: "plc", to: "plc", data: { did, op: operation.type } });

    return new Response("OK", {
      headers: { "content-type": "text/plain; charset=utf-8" }
    });
  };

  /** Every DID's operations, nullified ones too, a page of JSON lines at a time: after a `seq`, or (the legacy form) after a time. */
  const exportOps = (params: URLSearchParams): Response => {
    const asked = params.get("count");
    const count = asked ? Number.parseInt(asked, 10) : 1000;
    const after = params.get("after");

    if (Number.isNaN(count) || count < 1) {
      return json({ message: "Invalid count parameter" }, 400);
    }

    const page = Math.min(count, 1000);
    let lines: unknown[];

    if (after && /^\d+$/.test(after)) {
      const from = Number.parseInt(after, 10);

      lines = accepted
        .slice(from, from + page)
        .map(({ did, cid, createdAt, operation }, index) => ({
          did,
          cid,
          seq: from + index + 1,
          createdAt,
          operation,
          type: "sequenced_op"
        }));
    } else {
      const since = after ? new Date(after).getTime() : undefined;

      if (since !== undefined && Number.isNaN(since)) {
        return json({ message: "Invalid after parameter" }, 400);
      }

      lines = [...logs.values()]
        .flat()
        .filter(
          (entry) =>
            since === undefined || new Date(entry.createdAt).getTime() > since
        )
        .toSorted(
          (a, b) =>
            a.createdAt.localeCompare(b.createdAt) ||
            (a.cid < b.cid ? -1 : a.cid > b.cid ? 1 : 0)
        )
        .slice(0, page)
        .map(({ did, cid, createdAt, operation, nullified }) => ({
          did,
          cid,
          createdAt,
          operation,
          nullified
        }));
    }

    return new Response(lines.map((line) => JSON.stringify(line)).join("\n"), {
      headers: { "content-type": "application/jsonlines" }
    });
  };

  const handle = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);

    if (url.pathname === "/_health") {
      return json({ version: "terrarium" });
    }

    if (request.method === "GET" && url.pathname === "/") {
      return new Response(null, {
        status: 302,
        headers: { location: "https://web.plc.directory" }
      });
    }

    if (request.method === "GET" && url.pathname === "/export") {
      return exportOps(url.searchParams);
    }

    const [, encoded = "", ...rest] = url.pathname.split("/");
    const did = decodeURIComponent(encoded);
    const route = rest.join("/");

    if (request.method === "POST" && route === "") {
      return submit(did, request);
    }

    if (
      request.method !== "GET" ||
      !["", "data", "log", "log/last", "log/audit"].includes(route)
    ) {
      return notFound(did);
    }

    if (!PLC_DID.test(did)) {
      return json(
        { message: `Resolution of non-PLC DIDs not supported: ${did}` },
        400
      );
    }

    const audit = logs.get(did) ?? [];
    const log = audit.filter((entry) => !entry.nullified);
    const last = log.at(-1);

    if (!last) {
      return notFound(did);
    }

    // The CID of the operation it was read from, which an update can name in `If-Match`.
    const etag = { etag: `"${last.cid}"` };
    const { operation } = last;

    switch (route) {
      case "": {
        if (operation.type === "plc_tombstone") {
          return json({ message: `DID not available: ${did}` }, 404);
        }

        return Response.json(documentOf(did, operation), {
          headers: {
            "content-type": "application/did+ld+json; charset=utf-8",
            ...etag
          }
        });
      }
      case "data": {
        if (operation.type === "plc_tombstone") {
          return json({ message: `DID not available: ${did}` }, 404);
        }

        const { rotationKeys, verificationMethods, alsoKnownAs, services } =
          normalizeOp(operation);

        return json(
          { did, verificationMethods, rotationKeys, alsoKnownAs, services },
          200,
          etag
        );
      }
      case "log": {
        return json(log.map((entry) => entry.operation));
      }
      case "log/last": {
        return json(operation, 200, etag);
      }
      default: {
        return json(
          audit.map(({ allowedSigners: _, signedBy: __, ...entry }) => entry)
        );
      }
    }
  };

  return {
    // Readable from any page, as plc.directory is, so a browser app can resolve DIDs here too.
    async fetch(request) {
      const response =
        request.method === "OPTIONS"
          ? new Response(null, {
              status: 204,
              headers: {
                "access-control-allow-methods": "GET, POST",
                // Whatever the page asks to send, `If-Match` among them, as plc.directory's CORS allows.
                "access-control-allow-headers":
                  request.headers.get("access-control-request-headers") ?? ""
              }
            })
          : await handle(request);

      response.headers.set("access-control-allow-origin", "*");

      return response;
    },
    current(did) {
      const last = logs.get(did)?.findLast((entry) => !entry.nullified);

      if (!last || last.operation.type === "plc_tombstone") {
        return undefined;
      }

      const { alsoKnownAs, services } = normalizeOp(last.operation);

      return {
        handle: alsoKnownAs
          .find((alias) => alias.startsWith("at://"))
          ?.slice("at://".length)
          .toLowerCase(),
        pds: services["atproto_pds"]?.endpoint
      };
    }
  };
};
