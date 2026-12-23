import { isIP } from "node:net";
import * as v from "valibot";
import type { Apps } from "./apps";
import {
  EVENT_KINDS,
  formatEvent,
  formatSummary,
  type EventQuery
} from "./events";
import {
  isLoopback,
  PLC_HOST,
  PROXY_UNOWNED_HEADER,
  PROXY_URL_HEADER
} from "./hosts";
import type { Proxy } from "./proxy";
import type { Account, Group, ReferencePds, Terrarium } from "./terrarium";
import { together } from "./together";

/**
 * The control API: how the CLI, a test or an agent asks a running sandbox for accounts and fills them with records. Plain JSON over HTTP, so `curl` works as well as the CLI.
 *
 * - `GET /accounts`: every account, with its DID, handle, PDS URL and password.
 * - `POST /accounts` `{ name, handle?, password?, engine?, pds? }`: a new account, on its own Cirrus or on a reference PDS, `reference` unless `pds` names another. Or a list of them, made at once, and listed and given ports in the order they're given, as one after another would be.
 * - `GET /accounts/:name`
 * - `POST /accounts/:name/records` `[{ collection, rkey?, record }]`: write records to its repo.
 * - `POST /accounts/:name/lexicons` `[{ lexicon: 1, id, defs }]`: publish lexicons from it, as the network finds them.
 * - `GET /reference-pdses`, `POST /reference-pdses` `{ name? }` or a list of them, started at once, `GET /reference-pdses/:name`: the sandbox's reference PDSes, and one started with no accounts on it yet, `reference` unless it's given another name.
 * - `GET /groups`, `POST /groups` `{ name, founder, joinPolicy?, roles?, members?, host? }` or a list of them, made at once and listed in the order given, `GET /groups/:name`: groups on the sandbox's group hosts, each with its host's local address for a caller on this machine.
 * - `POST /groups/:name/join` `{ account, invite? }`, `POST /groups/:name/admit` `{ account, roles? }`: an account asks to join, with an invite's URI to redeem or without, and the group's founder lets it in.
 * - `POST /groups/:name/invite` `{ account }`: the group's founder invites an account, `{ invite }` the URI its join redeems.
 * - `POST /groups/:name/confirm` `{ account }`: the account's side of its membership, as its app writes it.
 * - `POST /groups/:name/records` `[{ collection, rkey?, record }]`: write records to its public repo, as its founder's app writes them as the group.
 * - `GET /jetstream`: whether it's paused, and which accounts it ignores.
 * - `POST /jetstream/pause`, `POST /jetstream/resume`: hold events back, then release them, as a relay that falls behind and catches up.
 * - `POST /jetstream/ignore/:name`, `POST /jetstream/heed/:name`: stop carrying an account's events, then start again, as a relay that drops a PDS.
 * - `GET /apps`, `POST /apps` `{ host, url }`, `DELETE /apps/:host`: apps running elsewhere on the LAN, put inside the sandbox at a `.internal` host.
 * - `GET /proxy`: the proxy for browsers' port, what Chrome needs to trust its certificates, and what it does with a request for anywhere the sandbox doesn't own: `unowned`, `"network"` or `"refuse"`.
 * - `GET /events?since&until&kind&component&failed&expected&limit&format=text`: the event log, filtered, the latest 50 by default, without bodies or headers.
 * - `GET /events/summary?since&until&component&format=text`: how many of each, how many requests failed, how many were refused as the protocol expects, and the latest failures.
 * - `GET /events/:seq`: one event in full, with its headers and the start of a refusal's body.
 * - `POST /events/marks` `{ label }`: a mark, to read since.
 * - `GET /health`
 *
 * A body is JSON, sent as `application/json`. Nothing asks who a caller is, so what a web page's requests say of themselves is what keeps pages out: see `turnedAway`.
 */

/** What a running server adds to the sandbox, for the control API to manage. */
export interface ControlOptions {
  /** Where it was told to listen, which it answers at when that's a name: any other name but `localhost` is refused. */
  readonly host?: string;
  readonly apps?: Apps;
  readonly proxy?: Pick<Proxy, "url" | "spki" | "ca" | "unowned">;
  /** Who the requests forwarded to `/_proxy` come from, in the event log: `preload` when left out, as any preloaded process's do. */
  readonly from?: string;
}

/** The part of what `GET /health` answers that every sandbox's does and nothing else's would. */
const healthSchema = v.object({
  plc: v.literal(`https://${PLC_HOST}`),
  jetstream: v.string(),
  accounts: v.number(),
  /** Left out by one that isn't listening. */
  local: v.optional(v.object({ plc: v.string(), jetstream: v.string() }))
});

/** How long a sandbox has to say it's there: longer than one was seen to be too busy to answer, and no longer, since what never answers isn't one. */
const HEALTH_MS = 10_000;

/** What the sandbox whose control API is at `url` says of itself. Rejects when nothing answers there in time, or what does isn't a sandbox. */
export const healthOf = async (
  url: string
): Promise<v.InferOutput<typeof healthSchema>> => {
  const response = await fetch(`${url}/health`, {
    signal: AbortSignal.timeout(HEALTH_MS)
  });
  const said = v.safeParse(
    v.pipe(v.string(), v.parseJson(), healthSchema),
    await response.text()
  );

  if (!response.ok || !said.success) {
    throw new Error(
      `what answers there, with a ${String(response.status)}, isn't a Terrarium sandbox's control API`
    );
  }

  return said.output;
};

const newAccountSchema = v.object({
  name: v.string(),
  handle: v.optional(v.string()),
  password: v.optional(v.string()),
  engine: v.optional(v.picklist(["cirrus", "reference"])),
  pds: v.optional(v.string())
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

/** One account, or several to make at once. */
const newAccountsSchema = v.union([
  newAccountSchema,
  v.array(newAccountSchema)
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

/** One group, or several to make at once. */
const newGroupsSchema = v.union([newGroupSchema, v.array(newGroupSchema)]);

const memberSchema = v.object({
  account: v.string(),
  roles: v.optional(v.array(v.string())),
  invite: v.optional(v.string())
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

/** Several reference PDSes to start at once, or one. A list first, since a list is an object too, and every key of one is optional. */
const newReferencePdsesSchema = v.union([
  v.array(v.object({ name: v.optional(v.string()) })),
  v.object({ name: v.optional(v.string()) })
]);

/** The sandbox's reference PDSes, listed and started, each as `shown` gives it. */
const referencePdses = async (
  terrarium: Terrarium,
  request: Request,
  name: string | undefined,
  shown: (pds: ReferencePds) => ReferencePds
): Promise<Response> => {
  if (name !== undefined && name !== "") {
    const found = terrarium.referencePdses().find((pds) => pds.name === name);

    return found
      ? json(shown(found))
      : problem(`There's no reference PDS called ${name}.`, 404);
  }

  if (request.method !== "POST") {
    return json(terrarium.referencePdses().map(shown));
  }

  const asked = v.parse(newReferencePdsesSchema, await request.json());

  // Each asked for in the order given, which is the order they're listed in and given ports by, whichever is ready first.
  return json(
    Array.isArray(asked)
      ? (
          await together(
            asked.map(async (each) => terrarium.startReferencePds(each.name))
          )
        ).map(shown)
      : shown(await terrarium.startReferencePds(asked.name)),
    201
  );
};

/** The group host's groups: listed, made, and joined, each as `shown` gives it. */
const groups = async (
  terrarium: Terrarium,
  request: Request,
  name: string | undefined,
  action: string | undefined,
  shown: (group: Group) => Group
): Promise<Response> => {
  if (name === undefined || name === "") {
    if (request.method !== "POST") {
      return json(terrarium.groups().map(shown));
    }

    const asked = v.parse(newGroupsSchema, await request.json());

    // Each asked for in the order given, which is the order they're listed in, whichever is made first.
    return json(
      Array.isArray(asked)
        ? (
            await together(
              asked.map(async (group) => terrarium.createGroup(group))
            )
          ).map(shown)
        : shown(await terrarium.createGroup(asked)),
      201
    );
  }

  const group = terrarium.group(name);

  if (!group) {
    return problem(`There's no group called ${name}.`, 404);
  }

  if (request.method === "POST" && action === "records") {
    return json(
      await terrarium.seedGroup(
        name,
        v.parse(seedSchema, await request.json())
      ),
      201
    );
  }

  if (
    request.method === "POST" &&
    (action === "invite" ||
      action === "join" ||
      action === "admit" ||
      action === "confirm")
  ) {
    const { account, roles, invite } = v.parse(
      memberSchema,
      await request.json()
    );

    if (action === "invite") {
      return json({ invite: await terrarium.invite(name, account) }, 201);
    }

    if (action === "join") {
      return json({
        status: await terrarium.joinGroup(name, account, invite)
      });
    }

    if (action === "confirm") {
      await terrarium.confirmMembership(name, account);

      return json({ confirmed: account });
    }

    await terrarium.admit(name, account, roles);

    return json({ admitted: account });
  }

  return json(shown(group));
};

const markSchema = v.object({ label: v.pipe(v.string(), v.minLength(1)) });

const kindsSchema = v.array(v.picklist(EVENT_KINDS));

/** A bound of an event query: a seq, or a mark's label. */
const bound = (value: string | null): number | string | undefined =>
  value === null ? undefined : /^\d+$/u.test(value) ? Number(value) : value;

/** A switch in a query string: on when it's there, but for `false` and `0`. */
const on = (value: string | null): boolean =>
  value !== null && value !== "false" && value !== "0";

/** An event query from a query string: `since` and `until` as a seq or a mark's label, `kind` as a list or repeated, `component`, `failed`, `expected`, `limit`. */
const eventQueryOf = (params: URLSearchParams): EventQuery => {
  const kinds = params
    .getAll("kind")
    .flatMap((kind) => kind.split(","))
    .filter(Boolean);
  const limit = params.get("limit");

  return {
    since: bound(params.get("since")),
    until: bound(params.get("until")),
    ...(kinds.length > 0 && { kinds: v.parse(kindsSchema, kinds) }),
    component: params.get("component") ?? undefined,
    failed: on(params.get("failed")),
    expected: on(params.get("expected")),
    ...(limit !== null && {
      limit: v.parse(
        v.pipe(v.string(), v.toNumber(), v.integer(), v.minValue(1)),
        limit
      )
    })
  };
};

const text = (body: string): Response =>
  new Response(body, {
    headers: { "content-type": "text/plain; charset=utf-8" }
  });

/** The event log: a filtered list, a summary, one event in full, and marks. With `format=text`, a list or summary comes as one line an event, for reading rather than parsing. */
const events = async (
  terrarium: Terrarium,
  request: Request,
  sub: string | undefined
): Promise<Response> => {
  const { searchParams } = new URL(request.url);
  const asText = searchParams.get("format") === "text";

  if (sub === "marks" && request.method === "POST") {
    const { label } = v.parse(markSchema, await request.json());

    return json(terrarium.events.mark(label), 201);
  }

  if (sub === "summary") {
    const summary = await terrarium.events.summary(eventQueryOf(searchParams));

    return asText ? text(formatSummary(summary)) : json(summary);
  }

  if (sub !== undefined && sub !== "") {
    const event = /^\d+$/u.test(sub)
      ? await terrarium.events.get(Number(sub))
      : undefined;

    return event ? json(event) : problem(`There's no event ${sub}.`, 404);
  }

  const listed = await terrarium.events.list(eventQueryOf(searchParams));

  return asText
    ? text(
        listed.length > 0 ? listed.map(formatEvent).join("\n") : "No events."
      )
    : json(listed);
};

export { PROXY_UNOWNED_HEADER, PROXY_URL_HEADER };

/**
 * A request another process intercepted (`@saeris/terrarium/register`), forwarded with the address it was for. Answered only for the sandbox's own addresses, so this is never a way out to the network.
 */
const proxy = async (
  terrarium: Terrarium,
  request: Request,
  from: string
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
    }),
    { from }
  );
};

/** Whether the control API answers a caller that reached it at `hostname`: an IP address, `localhost`, or `own`, the name it was told to listen at. Any other name may be a web page's own, made to resolve here so that the page's browser takes the control API for the page's server and lets it read every answer (DNS rebinding). Nobody can do that with an address, and every browser takes `localhost` to be this machine. Not `isLoopback`, which takes any name that starts with `127.`. */
const answersAt = (hostname: string, own: string | undefined): boolean =>
  isIP(hostname.replaceAll(/^\[|\]$/gu, "")) !== 0 ||
  hostname === "localhost" ||
  hostname.endsWith(".localhost") ||
  hostname === own?.toLowerCase();

/**
 * Why a request isn't answered at all, or undefined when it is. The control API has no password, and gives out every account's, so a web page open on this machine could read and change the sandbox if it were let in: a page can't help saying the name it reached this by, the site it's from, and the type of a body it's allowed to send without asking.
 *
 * What's forwarded to `/_proxy` carries the headers of the request it stands for, whose origin and type are for the PDS it's addressed to to judge, so only its host is checked. A page can't send one: that takes `PROXY_URL_HEADER`, which a browser asks leave to send to another origin first, and is never given it here.
 */
const turnedAway = async (
  request: Request,
  area: string | undefined,
  own: string | undefined
): Promise<Response | undefined> => {
  const here = new URL(request.url).origin.replace("//0.0.0.0", "//127.0.0.1");
  // HTTP/1.1 requires one, so a request without it is one made in this process, or by no browser.
  const host = request.headers.get("host");
  const reached = host === null ? here : `http://${host}`;

  if (
    host !== null &&
    !(URL.canParse(reached) && answersAt(new URL(reached).hostname, own))
  ) {
    return problem(
      `Terrarium's control API doesn't answer at the name "${host}", which could be a web page's own: use localhost or its machine's IP address instead (${here}).`,
      403
    );
  }

  if (area === "_proxy") {
    return undefined;
  }

  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");

  if (
    (origin !== null && origin !== new URL(reached).origin) ||
    site === "cross-site" ||
    site === "same-site"
  ) {
    return problem(
      `Terrarium's control API doesn't answer web pages of another origin${origin === null ? "" : ` (${origin})`}: ask it from a test, a server or the command line.`,
      403
    );
  }

  const type = request.headers.get("content-type");

  if (
    type?.split(";")[0]?.trim().toLowerCase() !== "application/json" &&
    // From a copy, since a body with nothing in it is no body.
    (await request.clone().arrayBuffer()).byteLength > 0
  ) {
    return problem(
      `Terrarium's control API takes JSON, sent with \`content-type: application/json\`, not ${type ?? "a body of no type"}.`,
      415
    );
  }

  return undefined;
};

/** Whether whoever asked is on this machine, by the host they reached the control API at: where a group host is for them, since it listens at `127.0.0.1` alone. */
const onThisMachine = (request: Request): boolean => {
  const host = request.headers.get("host");

  return host === null || isLoopback(new URL(`http://${host}`).hostname);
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
  (
    terrarium: Terrarium,
    { host, apps, proxy: browsers, from = "preload" }: ControlOptions = {}
  ) =>
  async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    const [, area, name, sub] = pathname.split("/");
    const refused = await turnedAway(request, area, host);

    if (refused) {
      return refused;
    }

    const reachable = reachableBy(request);
    const shown = (account: Account): Account =>
      account.local === undefined
        ? account
        : { ...account, local: reachable(account.local) };
    const shownPds = (pds: ReferencePds): ReferencePds =>
      pds.local === undefined ? pds : { ...pds, local: reachable(pds.local) };
    const shownGroup = (group: Group): Group => {
      if (onThisMachine(request)) {
        return group;
      }

      const { local: _, ...elsewhere } = group;

      return elsewhere;
    };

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
          ...(terrarium.referencePdses().length > 0 && {
            referencePdses: terrarium.referencePdses().map(shownPds)
          }),
          ...(terrarium.groupHost !== undefined && {
            groupHost: terrarium.groupHost,
            groups: terrarium.groups().length
          })
        });
      }

      if (area === "jetstream") {
        return jetstream(terrarium, request.method, name, sub);
      }

      if (area === "hosts") {
        return json(terrarium.hosts());
      }

      if (area === "_proxy") {
        return await proxy(terrarium, request, from);
      }

      if (area === "events") {
        return await events(terrarium, request, name);
      }

      if (area === "proxy" && browsers) {
        return json({
          port: Number(new URL(browsers.url).port),
          spki: browsers.spki,
          ca: browsers.ca,
          unowned: browsers.unowned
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

      if (area === "reference-pdses") {
        return await referencePdses(terrarium, request, name, shownPds);
      }

      if (area === "groups") {
        return await groups(terrarium, request, name, sub, shownGroup);
      }

      if (area !== "accounts") {
        return problem(`Nothing at ${pathname}.`, 404);
      }

      if (name === undefined || name === "") {
        if (request.method !== "POST") {
          return json(terrarium.accounts().map(shown));
        }

        const asked = v.parse(newAccountsSchema, await request.json());

        // Each asked for in the order given, which is the order they're listed in and given ports by, whichever is ready first.
        return json(
          Array.isArray(asked)
            ? (
                await together(
                  asked.map(async (account) => terrarium.createAccount(account))
                )
              ).map(shown)
            : shown(await terrarium.createAccount(asked)),
          201
        );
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
