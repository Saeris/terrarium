import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign
} from "node:crypto";
import * as v from "valibot";

/**
 * Making and filling groups on a group host, as a member's own app does: over the network alone, with service auth from each person's own PDS and a group token from the host, never by reaching into the host's database. So the same calls drive any host that implements Atmosphere Groups' methods.
 */

/** Who's who to the calls below: an account in the sandbox, signed in at its own PDS with its password. */
export interface Person {
  readonly did: string;
  readonly handle: string;
  readonly endpoint: string;
  readonly password: string;
}

/** A role in a group: an `org.atgrp.role` record in its members space, keyed by its ID. */
export interface GroupRole {
  /** Lowercase letters and `-`, 3 to 64 of them. */
  readonly id: string;
  readonly displayName?: string | undefined;
  readonly description?: string | undefined;
  /** What its holders may do as the group, in atproto's permission syntax, such as `repo:com.example.post` or `include:org.atgrp.authManageMembers`. */
  readonly permissions?: readonly string[] | undefined;
  /** The roles its holders may give and take away, `*` for every one. */
  readonly canAssign?: readonly string[] | undefined;
  /** Given to whoever joins without being admitted by someone, under an open policy. */
  readonly default?: boolean | undefined;
}

/** How someone gets in: `open` lets anyone in who asks, `approval` has them wait for a member who may admit them, and `invite` takes only those invited. */
export type JoinPolicy = "open" | "approval" | "invite";

/** A group host, as the calls below reach it: for the sandbox's own, `{ fetch: terrarium.fetch, host: "https://groups.terrarium.test", did: "did:web:groups.terrarium.test" }`, or a host of your own wherever you mounted it. */
export interface GroupHostClient {
  /** Any request to the sandbox. */
  readonly fetch: (request: Request) => Promise<Response>;
  /** The host's origin, such as `https://groups.terrarium.test`. */
  readonly host: string;
  /** Its service DID, the audience of service auth for its methods. */
  readonly did: string;
}

const sessionSchema = v.object({ accessJwt: v.string() });
const tokenSchema = v.object({ token: v.string() });
const createdSchema = v.object({ did: v.string(), members: v.string() });
const joinedSchema = v.object({ status: v.picklist(["admitted", "pending"]) });
const groupAuthSchema = v.object({ accessJwt: v.string() });
const resourceSchema = v.object({ resource: v.string() });
const requestsSchema = v.object({
  cursor: v.optional(v.string()),
  requests: v.array(v.object({ member: v.string() }))
});

const refused = async (what: string, response: Response): Promise<Error> =>
  new Error(`${what}: ${String(response.status)} ${await response.text()}`);

/** `person`'s session at their own PDS, signed in with their password. */
const session = async (
  { fetch }: GroupHostClient,
  person: Person
): Promise<string> => {
  const response = await fetch(
    new Request(`${person.endpoint}/xrpc/com.atproto.server.createSession`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        identifier: person.did,
        password: person.password
      })
    })
  );

  if (!response.ok) {
    throw await refused(`${person.handle} couldn't sign in`, response);
  }

  return v.parse(sessionSchema, await response.json()).accessJwt;
};

/** Service auth for the host's method `lxm`, as `person`'s PDS signs it for them. */
export const serviceAuth = async (
  client: GroupHostClient,
  person: Person,
  lxm: string
): Promise<string> => {
  const url = new URL(
    `${person.endpoint}/xrpc/com.atproto.server.getServiceAuth`
  );

  url.searchParams.set("aud", client.did);
  url.searchParams.set("lxm", lxm);

  const response = await client.fetch(
    new Request(url, {
      headers: { authorization: `Bearer ${await session(client, person)}` }
    })
  );

  if (!response.ok) {
    throw await refused(
      `${person.handle}'s PDS gave no service auth for ${lxm}`,
      response
    );
  }

  return v.parse(tokenSchema, await response.json()).token;
};

/** Call the host's method `lxm` as `person`, by service auth. */
const call = async (
  client: GroupHostClient,
  person: Person,
  lxm: string,
  input: unknown
): Promise<Response> =>
  client.fetch(
    new Request(`${client.host}/xrpc/${lxm}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${await serviceAuth(client, person, lxm)}`
      },
      body: JSON.stringify(input)
    })
  );

const b64 = (bytes: Buffer | string): string =>
  Buffer.from(bytes).toString("base64url");

/** A DPoP key, and the proofs it signs for POSTs to the host, each at `htu`, the URL as the host names it. */
const prover = (): ((
  htu: string,
  nonce?: string,
  token?: string
) => string) => {
  const keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = keys.publicKey.export({ format: "jwk" });

  return (htu, nonce, token) => {
    const header = { typ: "dpop+jwt", alg: "ES256", jwk };
    const claims = {
      jti: b64(randomBytes(12)),
      htm: "POST",
      htu,
      iat: Math.floor(Date.now() / 1000),
      ...(nonce !== undefined && { nonce }),
      ...(token !== undefined && {
        ath: b64(createHash("sha256").update(token).digest())
      })
    };
    const body = `${b64(JSON.stringify(header))}.${b64(JSON.stringify(claims))}`;
    const signature = sign("sha256", Buffer.from(body), {
      key: keys.privateKey,
      dsaEncoding: "ieee-p1363"
    });

    return `${body}.${b64(signature)}`;
  };
};

/** A write as the group in one of its spaces, as `com.atproto.space.applyWrites` takes it. */
export interface SpaceWrite {
  readonly action: "create" | "update" | "delete";
  readonly collection: string;
  readonly rkey: string;
  readonly value?: Readonly<Record<string, unknown>>;
}

/**
 * Write in `space` as the group, as `person` may: a group token from the host's `getGroupAuth`, bound to a DPoP key of its own, as the host's own console writes. The token's scope is what `person`'s roles let them write there, and the host checks each write against those roles again. Throws with the host's answer when it refuses.
 *
 *     await writeAsGroup(client, alice, club.did, membersSpace(club.did), [
 *       { action: "delete", collection: "org.atgrp.membership", rkey: bob.did }
 *     ]);
 */
export const writeAsGroup = async (
  client: GroupHostClient,
  person: Person,
  group: string,
  space: string,
  writes: readonly SpaceWrite[]
): Promise<void> => {
  const { resource } = v.parse(
    resourceSchema,
    await (
      await client.fetch(
        new Request(`${client.host}/.well-known/oauth-protected-resource`)
      )
    ).json()
  );
  const proof = prover();
  let nonce: string | undefined;
  /** A POST with a fresh proof, once more with the host's nonce if it asks for one. */
  const post = async (
    nsid: string,
    body: unknown,
    authorization: string,
    token?: string
  ): Promise<Response> => {
    for (let tries = 0; ; tries++) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- a retry needs the nonce the first answer gave.
      const response = await client.fetch(
        new Request(`${client.host}/xrpc/${nsid}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization,
            // As the host names itself.
            dpop: proof(`${resource}/xrpc/${nsid}`, nonce, token)
          },
          body: JSON.stringify(body)
        })
      );

      nonce = response.headers.get("dpop-nonce") ?? nonce;

      if (
        tries > 0 ||
        !(response.headers.get("www-authenticate") ?? "").includes(
          "use_dpop_nonce"
        )
      ) {
        return response;
      }
    }
  };
  const lxm = "org.atgrp.internal.getGroupAuth";
  const given = await post(
    lxm,
    { group, space },
    `Bearer ${await serviceAuth(client, person, lxm)}`
  );

  if (!given.ok) {
    throw await refused(
      `The group host gave ${person.handle} no token for ${space}`,
      given
    );
  }

  const token = v.parse(groupAuthSchema, await given.json()).accessJwt;
  const applied = await post(
    "com.atproto.space.applyWrites",
    {
      repo: group,
      space,
      writes: writes.map(({ action, ...write }) => ({
        $type: `com.atproto.space.applyWrites#${action}`,
        ...write
      }))
    },
    `DPoP ${token}`,
    token
  );

  // Done with: it's no longer among the group's sessions.
  await client.fetch(
    new Request(`${client.host}/oauth/revoke`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token })
    })
  );

  if (!applied.ok) {
    throw await refused(
      `The group host refused ${person.handle}'s writes as the group in ${space}`,
      applied
    );
  }
};

const serverSchema = v.object({
  pushed_authorization_request_endpoint: v.string(),
  token_endpoint: v.string(),
  revocation_endpoint: v.string()
});
const pushedSchema = v.object({ request_uri: v.string() });
const approvedSchema = v.object({ redirectUrl: v.string() });
const accessSchema = v.object({ access_token: v.string() });

/** A session as a group, from the host's OAuth: its methods, called with the session's token, as an app signed in as the group calls them. */
export interface GroupSession extends AsyncDisposable {
  /** POST `input` to the host's method `nsid`, as the group. */
  call(nsid: string, input: unknown): Promise<Response>;
  /** Sign the session out, as `await using` does at the end of its scope. */
  end(): Promise<void>;
}

/** An OAuth request's body. */
const form = (fields: Record<string, string>): string =>
  new URLSearchParams(fields).toString();

/** The atproto loopback client's redirect: never followed, since the host's approval answers the URL it would send a browser to. */
const LOOPBACK_REDIRECT = "http://127.0.0.1/";

/**
 * Sign in as `group` over the host's OAuth, as an app does, with `person` approving it as they would at the host's console: by their own service auth, which is how the console knows them. The app is atproto's loopback client (`http://localhost`), which needs no metadata document anyone has to serve, asking for `scope`; it gets what `person`'s roles let them grant of it, and the host checks those roles again at every call. The way into the group's public repo, which no group token from `getGroupAuth` reaches: a space's token is for that space alone.
 *
 *     await using session = await groupSession(client, alice, club.did, "atproto repo:com.example.post");
 *     await session.call("com.atproto.repo.createRecord", { repo: club.did, collection: "com.example.post", record });
 */
export const groupSession = async (
  client: GroupHostClient,
  person: Person,
  group: string,
  scope: string
): Promise<GroupSession> => {
  const read = async (path: string): Promise<unknown> =>
    (await client.fetch(new Request(`${client.host}${path}`))).json();
  const server = v.parse(
    serverSchema,
    await read("/.well-known/oauth-authorization-server")
  );
  const { resource } = v.parse(
    resourceSchema,
    await read("/.well-known/oauth-protected-resource")
  );
  const proof = prover();
  let nonce: string | undefined;
  /** A POST to `url` with a fresh proof, once more with the host's nonce if it asks for one: its authorization server as OAuth asks (a 400, `use_dpop_nonce`), its methods as a resource does (a 401 saying so). */
  const post = async (
    url: string,
    body: string,
    type: string,
    token?: string
  ): Promise<Response> => {
    for (let tries = 0; ; tries++) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- a retry needs the nonce the first answer gave.
      const response = await client.fetch(
        new Request(url, {
          method: "POST",
          headers: {
            "content-type": type,
            dpop: proof(url, nonce, token),
            ...(token !== undefined && { authorization: `DPoP ${token}` })
          },
          body
        })
      );
      const given = response.headers.get("dpop-nonce");

      nonce = given ?? nonce;

      const asked =
        (response.headers.get("www-authenticate") ?? "").includes(
          "use_dpop_nonce"
        ) ||
        (response.status === 400 &&
          // oxlint-disable-next-line eslint/no-await-in-loop -- read only to see whether to retry.
          (await response.clone().text()).includes("use_dpop_nonce"));

      if (tries > 0 || given === null || !asked) {
        return response;
      }
    }
  };
  const FORM = "application/x-www-form-urlencoded";
  const clientId = `http://localhost?${form({ redirect_uri: LOOPBACK_REDIRECT, scope })}`;
  const verifier = b64(randomBytes(32));
  const pushed = await post(
    server.pushed_authorization_request_endpoint,
    form({
      client_id: clientId,
      response_type: "code",
      redirect_uri: LOOPBACK_REDIRECT,
      scope,
      state: b64(randomBytes(12)),
      code_challenge: b64(createHash("sha256").update(verifier).digest()),
      code_challenge_method: "S256",
      login_hint: group
    }),
    FORM
  );

  if (!pushed.ok) {
    throw await refused(
      `The group host refused an app's request to sign in as ${group}`,
      pushed
    );
  }

  const approved = await call(
    client,
    person,
    "org.atgrp.internal.approveAuthorization",
    {
      requestUri: v.parse(pushedSchema, await pushed.json()).request_uri,
      group
    }
  );

  if (!approved.ok) {
    throw await refused(
      `The group host refused ${person.handle}'s approval of an app signing in as ${group}`,
      approved
    );
  }

  const code = new URL(
    v.parse(approvedSchema, await approved.json()).redirectUrl
  ).searchParams.get("code");

  if (code === null) {
    throw new Error(
      `The group host approved ${person.handle}'s sign-in as ${group} without a code.`
    );
  }

  const tokens = await post(
    server.token_endpoint,
    form({
      grant_type: "authorization_code",
      code,
      redirect_uri: LOOPBACK_REDIRECT,
      client_id: clientId,
      code_verifier: verifier
    }),
    FORM
  );

  if (!tokens.ok) {
    throw await refused(`The group host gave no token for ${group}`, tokens);
  }

  const token = v.parse(accessSchema, await tokens.json()).access_token;
  let ended: Promise<void> | undefined;
  const end = async (): Promise<void> => {
    ended ??= (async (): Promise<void> => {
      // Done with: it's no longer among the group's sessions.
      await post(
        server.revocation_endpoint,
        form({ token, client_id: clientId }),
        FORM
      );
    })();

    return ended;
  };

  return {
    async call(nsid, input) {
      // At the host, as the sandbox reaches it; proved for the URL as the host names itself.
      const proved = `${resource}/xrpc/${nsid}`;

      for (let tries = 0; ; tries++) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- a retry needs the nonce the first answer gave.
        const response = await client.fetch(
          new Request(`${client.host}/xrpc/${nsid}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `DPoP ${token}`,
              dpop: proof(proved, nonce, token)
            },
            body: JSON.stringify(input)
          })
        );

        nonce = response.headers.get("dpop-nonce") ?? nonce;

        if (
          tries > 0 ||
          !(response.headers.get("www-authenticate") ?? "").includes(
            "use_dpop_nonce"
          )
        ) {
          return response;
        }
      }
    },
    end,
    [Symbol.asyncDispose]: end
  };
};

/** A group's members space, where its roles and memberships are. */
export const membersSpace = (group: string): string =>
  `at:space/${group}/org.atgrp.members/self`;

/** The roles a new group starts with, which a group's own roles update rather than make. */
const STARTING_ROLES: ReadonlySet<string> = new Set(["admin", "member"]);

export interface CreatedGroup {
  readonly did: string;
}

/** Start a group, with `founder` as its first admin, and give it `roles`. */
export const createGroup = async (
  client: GroupHostClient,
  founder: Person,
  {
    handle,
    displayName,
    description,
    joinPolicy,
    roles = []
  }: {
    readonly handle: string;
    readonly displayName: string;
    readonly description?: string | undefined;
    readonly joinPolicy?: JoinPolicy | undefined;
    readonly roles?: readonly GroupRole[] | undefined;
  }
): Promise<CreatedGroup> => {
  const created = await call(
    client,
    founder,
    "org.atgrp.internal.createGroup",
    {
      handle,
      displayName,
      ...(description !== undefined && { description }),
      ...(joinPolicy !== undefined && { joinPolicy })
    }
  );

  if (!created.ok) {
    throw await refused(`The group host refused ${handle}`, created);
  }

  const { did, members } = v.parse(createdSchema, await created.json());

  if (roles.length > 0) {
    await writeAsGroup(
      client,
      founder,
      did,
      members,
      roles.map(({ id, permissions, canAssign, ...about }) => ({
        action: STARTING_ROLES.has(id) ? "update" : "create",
        collection: "org.atgrp.role",
        rkey: id,
        value: {
          $type: "org.atgrp.role",
          ...Object.fromEntries(
            Object.entries(about).filter(([, value]) => value !== undefined)
          ),
          ...(permissions !== undefined && { permissions }),
          ...(canAssign !== undefined && { canAssign })
        }
      }))
    );
  }

  return { did };
};

/** Ask to join `group` as `person`, as their app does: `admitted` at once, or `pending` until a member admits them. With `invite`, the URI of one the group wrote in their inbox, they're let in whatever the group's join policy, with its default roles. */
export const requestJoin = async (
  client: GroupHostClient,
  person: Person,
  group: string,
  invite?: string
): Promise<"admitted" | "pending"> => {
  const asked = await call(client, person, "org.atgrp.requestJoin", {
    group,
    invite
  });

  if (!asked.ok) {
    throw await refused(
      `The group host refused ${person.handle}'s request to join`,
      asked
    );
  }

  return v.parse(joinedSchema, await asked.json()).status;
};

/** Whether `member` is waiting to join `group`, among the requests the host's `listJoinRequests` lists for `asker`. */
const isWaiting = async (
  client: GroupHostClient,
  asker: Person,
  group: string,
  member: string
): Promise<boolean> => {
  const lxm = "org.atgrp.listJoinRequests";
  let cursor: string | undefined;

  do {
    const url = new URL(`${client.host}/xrpc/${lxm}`);

    url.searchParams.set("group", group);
    url.searchParams.set("limit", "100");

    if (cursor !== undefined) {
      url.searchParams.set("cursor", cursor);
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- each page follows the cursor the one before gave.
    const token = await serviceAuth(client, asker, lxm);
    // oxlint-disable-next-line eslint/no-await-in-loop -- likewise.
    const listed = await client.fetch(
      new Request(url, { headers: { authorization: `Bearer ${token}` } })
    );

    if (!listed.ok) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the refusal ends the loop.
      throw await refused(
        `The group host didn't list ${asker.handle} the requests to join ${group}`,
        listed
      );
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- the page just fetched.
    const page = v.parse(requestsSchema, await listed.json());

    if (page.requests.some((request) => request.member === member)) {
      return true;
    }

    ({ cursor } = page);
  } while (cursor !== undefined);

  return false;
};

/**
 * Give `member` their `roles` in `group`, as `admitter` writes them as the group: admitting them if they're waiting to join, or changing the roles of a member. `member` is always among them, as the host requires.
 */
export const admit = async (
  client: GroupHostClient,
  admitter: Person,
  group: string,
  member: string,
  roles: readonly string[]
): Promise<void> => {
  // Writing a requester's membership approves their request; anyone not waiting is a member already, whose membership is there to change. Asked first, since what a host answers a membership made over one that's there is its own: Atmosphere Groups names no error for it.
  const action = (await isWaiting(client, admitter, group, member))
    ? "create"
    : "update";

  await writeAsGroup(client, admitter, group, membersSpace(group), [
    {
      action,
      collection: "org.atgrp.membership",
      rkey: member,
      value: {
        $type: "org.atgrp.membership",
        roles: [...new Set(["member", ...roles])],
        createdAt: new Date().toISOString()
      }
    }
  ]);
};

/** Someone's inbox, the space under their own DID where groups write their invites to them. */
export const inboxOf = (did: string): string =>
  `at:space/${did}/org.atgrp.inbox/self`;

const SORTABLE = "234567abcdefghijklmnopqrstuvwxyz";
let lastTid = 0n;

/** A TID, as a record key: microseconds since 1970 and a clock ID, in sortable base32. Never the same twice in one process. */
const tid = (): string => {
  const micros = BigInt(Date.now()) * 1000n;

  lastTid = micros > lastTid ? micros : lastTid + 1n;

  let n = (lastTid << 10n) | BigInt(Math.floor(Math.random() * 1024));
  let key = "";

  for (let i = 0; i < 13; i++) {
    key = SORTABLE[Number(n & 31n)] + key;
    n >>= 5n;
  }

  return key;
};

/**
 * Invite `invitee` to `group`, as `inviter` writes it as the group: an `org.atgrp.invite` in the group's repo, in the invitee's inbox. Answers its URI, which the invitee's `requestJoin` redeems, whatever the group's join policy.
 */
export const invite = async (
  client: GroupHostClient,
  inviter: Person,
  group: string,
  invitee: string,
  {
    message,
    expiresAt
  }: { readonly message?: string; readonly expiresAt?: Date } = {}
): Promise<string> => {
  const inbox = inboxOf(invitee);
  const rkey = tid();

  await writeAsGroup(client, inviter, group, inbox, [
    {
      action: "create",
      collection: "org.atgrp.invite",
      rkey,
      value: {
        $type: "org.atgrp.invite",
        createdAt: new Date().toISOString(),
        ...(message === undefined ? {} : { message }),
        ...(expiresAt === undefined
          ? {}
          : { expiresAt: expiresAt.toISOString() })
      }
    }
  ]);

  return `${inbox}/${group}/org.atgrp.invite/${rkey}`;
};

/**
 * Write `person`'s side of their membership, an `org.atgrp.confirmation` in their own repo in the group's members space, at their own PDS, which tells the host. What says they've accepted, as an app writes it once someone joins.
 */
export const confirm = async (
  client: GroupHostClient,
  person: Person,
  group: string
): Promise<void> => {
  const response = await client.fetch(
    new Request(`${person.endpoint}/xrpc/com.atproto.space.putRecord`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${await session(client, person)}`
      },
      body: JSON.stringify({
        repo: person.did,
        space: membersSpace(group),
        collection: "org.atgrp.confirmation",
        rkey: "self",
        record: {
          $type: "org.atgrp.confirmation",
          createdAt: new Date().toISOString()
        }
      })
    })
  );

  if (!response.ok) {
    throw await refused(
      `${person.handle}'s PDS refused their confirmation in ${membersSpace(group)}`,
      response
    );
  }
};
