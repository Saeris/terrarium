import * as v from "valibot";
import { PLC_HOST } from "./hosts";

/**
 * The part of Slingshot, microcosm's identity and record cache at `slingshot.microcosm.blue`, that apps learn handles from: `com.bad-example.identity.resolveMiniDoc`, or its alias `blue.microcosm.identity.resolveMiniDoc`, an account's DID, handle, PDS and signing key in one answer. Indexers such as Contrail ask it first, and without an answer show an account by its DID. Answered from the sandbox's own accounts and groups and their DID documents, so nothing is asked of the real Slingshot. Anything else gets "not implemented" rather than a trip to the network.
 */

export interface SlingshotAccount {
  readonly did: string;
  readonly handle: string;
}

/** What Slingshot says of an account. */
interface MiniDoc {
  readonly did: string;
  readonly handle: string;
  readonly pds: string;
  /** The `#atproto` key, as its DID document gives it (`publicKeyMultibase`). */
  readonly signing_key: string;
}

const didDocumentSchema = v.looseObject({
  verificationMethod: v.array(
    v.looseObject({ id: v.string(), publicKeyMultibase: v.string() })
  ),
  service: v.array(
    v.looseObject({ id: v.string(), serviceEndpoint: v.string() })
  )
});

/** The method's names: Slingshot's first, and `blue.microcosm`'s, an alias it means to keep, which some clients call first. */
const RESOLVE_MINI_DOC: ReadonlySet<string> = new Set([
  "com.bad-example.identity.resolveMiniDoc",
  "blue.microcosm.identity.resolveMiniDoc"
]);

/** Slingshot's refusals are all a 400 `InvalidRequest`. */
const invalid = (message: string): Response =>
  Response.json({ error: "InvalidRequest", message }, { status: 400 });

export const slingshot = (
  accounts: () => readonly SlingshotAccount[],
  /** The PLC directory, for each account's DID document. */
  plc: (request: Request) => Promise<Response>
): ((request: Request) => Promise<Response>) => {
  const miniDoc = async ({
    did,
    handle
  }: SlingshotAccount): Promise<MiniDoc | undefined> => {
    const answer = await plc(new Request(`https://${PLC_HOST}/${did}`));
    const document = v.safeParse(
      didDocumentSchema,
      answer.ok ? await answer.json() : undefined
    );

    if (!document.success) {
      return undefined;
    }

    const { verificationMethod, service } = document.output;
    const pds = service.find(({ id }) => id.endsWith("#atproto_pds"));
    const key = verificationMethod.find(({ id }) => id.endsWith("#atproto"));

    return pds && key
      ? {
          did,
          handle,
          pds: pds.serviceEndpoint,
          signing_key: key.publicKeyMultibase
        }
      : undefined;
  };

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const method = url.pathname.replace(/^\/xrpc\//u, "");

    if (!RESOLVE_MINI_DOC.has(method)) {
      return Response.json(
        {
          error: "MethodNotImplemented",
          message: `Terrarium's Slingshot doesn't implement ${method}.`
        },
        { status: 501 }
      );
    }

    const identifier = url.searchParams.get("identifier") ?? "";
    const account = accounts().find(
      ({ did, handle }) =>
        did === identifier || handle === identifier.toLowerCase()
    );
    const found = account && (await miniDoc(account));

    if (found) {
      return Response.json(found);
    }

    return invalid(
      identifier.startsWith("did:")
        ? "Failed to find DID doc"
        : "Could not resolve handle identifier to a DID"
    );
  };
};
