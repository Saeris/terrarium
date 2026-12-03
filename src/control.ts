import * as v from "valibot";
import type { Apps } from "./apps";
import type { Proxy } from "./proxy";
import type { Account, Terrarium } from "./terrarium";

/**
 * The control API: how the CLI, a test or an agent asks a running sandbox for accounts and fills them with records. Plain JSON over HTTP, so `curl` works as well as the CLI.
 *
 * - `GET /accounts`: every account, with its DID, handle, PDS URL and password.
 * - `POST /accounts` `{ name, handle?, password?, engine? }`: a new account, on its own Cirrus or on the reference PDS.
 * - `GET /accounts/:name`
 * - `POST /accounts/:name/records` `[{ collection, rkey?, record }]`: write records to its repo.
 * - `POST /accounts/:name/lexicons` `[{ lexicon: 1, id, defs }]`: publish lexicons from it, as the network finds them.
 * - `GET /groups`, `POST /groups` `{ name, founder, joinPolicy?, roles?, members?, host? }`, `GET /groups/:name`: groups on the sandbox's group hosts.
 * - `POST /groups/:name/join` `{ account }`, `POST /groups/:name/admit` `{ account, roles? }`: an account asks to join, and the group's founder lets it in.
 * - `POST /groups/:name/confirm` `{ account }`: the account's side of its membership, as its app writes it.
 * - `GET /jetstream`: whether it's paused, and which accounts it ignores.
 * - `POST /jetstream/pause`, `POST /jetstream/resume`: hold events back, then release them, as a relay that falls behind and catches up.
 * - `POST /jetstream/ignore/:name`, `POST /jetstream/heed/:name`: stop carrying an account's events, then start again, as a relay that drops a PDS.
 * - `GET /apps`, `POST /apps` `{ host, url }`, `DELETE /apps/:host`: apps running elsewhere on the LAN, put inside the sandbox at a `.internal` host.
 * - `GET /proxy`: the proxy for browsers' port, and what Chrome needs to trust its certificates.
 * - `GET /health`
 */

/** What a running server adds to the sandbox, for the control API to manage. */
export interface ControlOptions {
  readonly apps?: Apps;
  readonly proxy?: Pick<Proxy, "url" | "spki" | "ca">;
}

const newAccountSchema = v.object({
  name: v.string(),
  handle: v.optional(v.string()),
  password: v.optional(v.string()),
  engine: v.optional(v.picklist(["cirrus", "reference"]))
});

const seedRecordSchema = v.object({
  collection: v.string(),
  rkey: v.optional(v.string()),
  record: v.record(v.string(), v.unknown())
});

/** A list of records, or `{ records }`, so a fixture file can carry other keys beside them. */
const seedSchema = v.union([
  v.array(seedRecordSchema),
  v.pipe(
    v.object({ records: v.array(seedRecordSchema) }),
    v.transform(({ records }) => records)
  )
]);

const newGroupSchema = v.object({
  name: v.string(),
  founder: v.string(),
  displayName: v.optional(v.string()),
  description: v.optional(v.string()),
  joinPolicy: v.optional(v.picklist(["open", "approval", "invite"])),
  roles: v.optional(
    v.array(
      v.object({
        id: v.string(),
        displayName: v.optional(v.string()),
        description: v.optional(v.string()),
        permissions: v.optional(v.array(v.string())),
        canAssign: v.optional(v.array(v.string())),
        default: v.optional(v.boolean())
      })
    )
  ),
  members: v.optional(v.record(v.string(), v.array(v.string()))),
  host: v.optional(v.string())
});

const memberSchema = v.object({
  account: v.string(),
  roles: v.optional(v.array(v.string()))
});

/** Lexicon documents, whose ids the sandbox checks when it publishes them. */
const lexiconsSchema = v.array(
  v.looseObject({
    lexicon: v.literal(1),
    id: v.string(),
    defs: v.record(v.string(), v.unknown())
  })
);

const json = (body: unknown, status = 200): Response =>
  Response.json(body, { status });

const problem = (error: unknown, status = 400): Response =>
  json(
    {
      error:
        error instanceof v.ValiError
          ? v.summarize(error.issues)
          : error instanceof Error
            ? error.message
            : String(error)
    },
    status
  );

const jetstream = (
  terrarium: Terrarium,
  method: string,
  action: string | undefined,
  name: string | undefined
): Response => {
  const faults = terrarium.jetstream;

  if (method === "GET" && (action === undefined || action === "")) {
    return json(faults.state);
  }

  if (method === "POST" && (action === "pause" || action === "resume")) {
    faults[action]();

    return json(faults.state);
  }

  if (method === "POST" && (action === "ignore" || action === "heed")) {
    const account = name === undefined ? undefined : terrarium.account(name);

    if (!account) {
      return problem(`There's no account called ${String(name)}.`, 404);
    }

    faults[action](account.did);

    return json(faults.state);
  }

  return problem(`Jetstream has no ${String(action)}.`, 404);
};

/** The group host's groups: listed, made, and joined. */
const groups = async (
  terrarium: Terrarium,
  request: Request,
  name: string | undefined,
  action: string | undefined
): Promise<Response> => {
  if (name === undefined || name === "") {
    return request.method === "POST"
      ? json(
          await terrarium.createGroup(
            v.parse(newGroupSchema, await request.json())
          ),
          201
        )
      : json(terrarium.groups());
  }

  const group = terrarium.group(name);

  if (!group) {
    return problem(`There's no group called ${name}.`, 404);
  }

  if (
    request.method === "POST" &&
    (action === "join" || action === "admit" || action === "confirm")
  ) {
    const { account, roles } = v.parse(memberSchema, await request.json());

    if (action === "join") {
      return json({ status: await terrarium.joinGroup(name, account) });
    }

    if (action === "confirm") {
      await terrarium.confirmMembership(name, account);

      return json({ confirmed: account });
    }

    await terrarium.admit(name, account, roles);

    return json({ admitted: account });
  }

  return json(group);
};

/** The header carrying the address a forwarded request was really for. */
export const PROXY_URL_HEADER = "x-terrarium-url";

/** Set on the answer to a forwarded request the sandbox doesn't own, so the interceptor that forwarded it can send it where it was going instead. */
export const PROXY_UNOWNED_HEADER = "x-terrarium-unowned";

/**
 * A request another process intercepted (`@saeris/terrarium/register`), forwarded with the address it was for. Answered only for the sandbox's own addresses, so this is never a way out to the network.
 */
const proxy = async (
  terrarium: Terrarium,
  request: Request
): Promise<Response> => {
  const target = request.headers.get(PROXY_URL_HEADER);

  if (target === null || !terrarium.owns(target)) {
    const refused = problem(
      `Terrarium forwards only requests for its own addresses, and ${String(target)} isn't one.`,
      403
    );

    refused.headers.set(PROXY_UNOWNED_HEADER, "1");

    return refused;
  }

  const headers = new Headers(request.headers);

  headers.delete(PROXY_URL_HEADER);
  headers.delete("host");

  const body =
    request.method === "GET" || request.method === "HEAD"
      ? undefined
      : await request.arrayBuffer();

  return terrarium.fetch(
    new Request(target, {
      method: request.method,
      headers,
      redirect: "manual",
      ...(body !== undefined && { body })
    })
  );
};

/**
 * A sandbox listening on every interface has its local ports at 0.0.0.0, which is nowhere to a client on another laptop (or, on Windows, on this one). Each is given at the host the caller reached the control API by instead, which is one they can reach.
 */
const reachableBy = (request: Request): ((address: string) => string) => {
  const host = request.headers.get("host");
  const hostname = host === null ? null : new URL(`http://${host}`).hostname;

  return (address) =>
    hostname === null
      ? address
      : address.replace(
          /^(?<scheme>[a-z]+:\/\/)0\.0\.0\.0(?=:)/u,
          `$<scheme>${hostname}`
        );
};

export const control =
  (terrarium: Terrarium, { apps, proxy: browsers }: ControlOptions = {}) =>
  async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    const [, area, name, sub] = pathname.split("/");
    const reachable = reachableBy(request);
    const shown = (account: Account): Account =>
      account.local === undefined
        ? account
        : { ...account, local: reachable(account.local) };

    try {
      if (area === "health") {
        return json({
          plc: terrarium.plcUrl,
          jetstream: terrarium.jetstreamUrl,
          ...(terrarium.local && {
            local: {
              plc: reachable(terrarium.local.plc),
              jetstream: reachable(terrarium.local.jetstream)
            }
          }),
          accounts: terrarium.accounts().length,
          ...(terrarium.groupHost !== undefined && {
            groupHost: terrarium.groupHost,
            groups: terrarium.groups().length
          })
        });
      }

      if (area === "jetstream") {
        return jetstream(terrarium, request.method, name, sub);
      }

      if (area === "_proxy") {
        return await proxy(terrarium, request);
      }

      if (area === "proxy" && browsers) {
        return json({
          port: Number(new URL(browsers.url).port),
          spki: browsers.spki,
          ca: browsers.ca
        });
      }

      if (area === "apps" && apps) {
        if (request.method === "POST") {
          return json(await apps.add(await request.json()), 201);
        }

        if (request.method === "DELETE" && name !== undefined) {
          return (await apps.remove(name))
            ? json({ removed: name })
            : problem(`There's no app at ${name}.`, 404);
        }

        return json(apps.list());
      }

      if (area === "groups") {
        return await groups(terrarium, request, name, sub);
      }

      if (area !== "accounts") {
        return problem(`Nothing at ${pathname}.`, 404);
      }

      if (name === undefined || name === "") {
        return request.method === "POST"
          ? json(
              shown(
                await terrarium.createAccount(
                  v.parse(newAccountSchema, await request.json())
                )
              ),
              201
            )
          : json(terrarium.accounts().map(shown));
      }

      const account = terrarium.account(name);

      if (!account) {
        return problem(`There's no account called ${name}.`, 404);
      }

      if (sub === "records" && request.method === "POST") {
        return json(
          await terrarium.seed(name, v.parse(seedSchema, await request.json())),
          201
        );
      }

      if (sub === "lexicons" && request.method === "POST") {
        return json(
          await terrarium.publishLexicons(
            name,
            v.parse(lexiconsSchema, await request.json())
          ),
          201
        );
      }

      return json(shown(account));
    } catch (error) {
      return problem(error);
    }
  };
