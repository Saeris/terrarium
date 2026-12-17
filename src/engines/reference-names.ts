import { PDS_DOMAIN } from "../hosts";

/** The reference PDS an account is on unless it names another: the one a Terrarium with a single reference PDS had. */
export const DEFAULT_REFERENCE_PDS = "reference";

/** Where a reference PDS is, by its name. */
export interface ReferencePdsNames {
  /** Where every account on it lives, as its `PDS_HOSTNAME` says, and its service DID (`did:web:reference.terrarium.test`) names it. */
  readonly host: string;
  /** The domain its accounts' handles are under, as bsky.social's are under `.bsky.social`: it answers for these itself, and looks every other handle up as anyone would. */
  readonly handleDomain: string;
}

/** Where the reference PDS called `name` is: `reference` is at `reference.terrarium.test`, its accounts' handles under `reference.test`. */
export const referencePdsNames = (name: string): ReferencePdsNames => ({
  host: `${name}.${PDS_DOMAIN}`,
  handleDomain: `${name}.test`
});

/** Where every account on the default reference PDS lives. */
export const REFERENCE_HOST = referencePdsNames(DEFAULT_REFERENCE_PDS).host;

/** The domain the default reference PDS's accounts' handles are under. */
export const REFERENCE_HANDLE_DOMAIN = referencePdsNames(
  DEFAULT_REFERENCE_PDS
).handleDomain;
