import { PDS_DOMAIN } from "../hosts";

/** The group host's name, unless it's given another: what its addresses are made from. */
export const DEFAULT_GROUP_HOST = "groups";

/** Where a group host is, by its name. */
export interface GroupHostNames {
  /** Where it lives, as its `PUBLIC_URL` says and its DID (`did:web:groups.terrarium.test`) names it. */
  readonly host: string;
  /** The domain its groups' handles are under: `club.groups.test`. */
  readonly handleDomain: string;
  /** Where its console is, inside the sandbox: a `.internal` host, since it's an OAuth client of each member's PDS, and the host won't be one at a `.test` name. */
  readonly console: string;
}

/** Where the group host called `name` is: `groups` is at `groups.terrarium.test`, its groups' handles under `groups.test`, and its console at `groups.internal`. */
export const groupHostNames = (name: string): GroupHostNames => ({
  host: `${name}.${PDS_DOMAIN}`,
  handleDomain: `${name}.test`,
  console: `${name}.internal`
});

/** The console of the group host at `endpoint`, as a group's `endpoint` names its host. */
export const consoleOf = (endpoint: string): string =>
  groupHostNames(new URL(endpoint).hostname.slice(0, -`.${PDS_DOMAIN}`.length))
    .console;
