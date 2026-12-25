import { styleText } from "node:util";
import type { CLIShortcut, ViteDevServer } from "vite";
import type { ShareConfig } from "./config";
import { inert } from "./inert";
import type { Inside } from "./outside";
import type { Invitation, Pending, Share, ShareEvent, Viewer } from "./share";
import type { Awaiting } from "./transport";

/**
 * The share of a dev server as its developer has it: opened and closed by the Vite plugin's option, its `api` and the terminal's shortcuts, and told of in the terminal.
 *
 * There's one at a time in a process, and what's known of it is the process's rather than this module's: a restart reads the config again, and may load another copy of this module with it, which has to find the share the last one left open, to take it over or to have it closed.
 */

/** Which plugin a dev server was made with, and how it would share it: a restart makes both again. */
export interface Host {
  /** The plugin's own, to tell it from another's. */
  readonly plugin: object;
  readonly server: ViteDevServer;
  /** What a share of it leads into, if it has an address to lead into. */
  readonly inside: Inside | undefined;
  /** The PDSes of its config's accounts, in the config's order, where viewers go to sign in: the first of them are given addresses as a share of it starts. */
  readonly pdses: readonly string[];
  /** How it's shared, or undefined when its options don't ask for it to be. */
  readonly wanted: ShareConfig | undefined;
}

interface State {
  /** The share open now, or being opened, if one is. */
  share?: Share | undefined;
  /** How it was asked for, and its app's address once it's open. */
  config?: ShareConfig | undefined;
  at?: string | undefined;
  /** The dev server it's a share of. */
  host?: Host | undefined;
  /** While that dev server restarts, what it was made from, and the one made in its place, if that would go on with the share. */
  source?: object | undefined;
  heir?: Host | undefined;
  /** The dev server made last, whose terminal it is. */
  latest?: Host | undefined;
  /** Whoever the terminal last asked about, which is whom its shortcuts decide on, and when it did. */
  asked?: { readonly id: string; readonly at: number } | undefined;
  /** Whether the terminal has the share's shortcuts, which a knock says to press. */
  pressable: boolean;
  /** Whether nobody's there to share for, so no option opens a share. */
  withheld?: boolean;
  /** Whether what becomes of each viewer goes unsaid, since it's said of all of them together. */
  quiet?: boolean;
}

/** Numbered, since a copy of another version's may be here too. */
const STATE = Symbol.for("@saeris/terrarium/sharing/1");

const everywhere: typeof globalThis & { [STATE]?: State } = globalThis;

const state: State = everywhere[STATE] ?? { pressable: false };

everywhere[STATE] = state;

/** How soon after the terminal asks about someone an answer can't yet be about them: it was typed for whoever was asked about before. */
const TOO_SOON = 300;

/** How long Cloudflare takes to give an address, as it's been seen to, for whoever is waiting on one. */
const HOW_LONG =
  "which has taken anywhere from under a minute to over ten minutes";

/** What a network does that keeps Terrarium from seeing an address work, for as long as it does it. */
const BLOCKED =
  "It may work all the same, but nobody is given an address Terrarium hasn't seen work, so on this network it would wait for good.";

/** Why an address doesn't work yet, by what it's waiting on, and what there is to do about it, if there's anything. */
const WHY: { readonly [What in Awaiting]: string } = {
  connecting:
    "cloudflared hasn't connected to Cloudflare. If it never does, something on this network keeps it from connecting out, which it does on port 7844.",
  asking:
    "the nameservers that would know its name haven't said yet whether it's published.",
  publishing: `Cloudflare hasn't finished publishing its name, ${HOW_LONG}.`,
  unheard: `this network seems to block the checks Terrarium makes: it can't ask Cloudflare's nameservers whether the name is published. ${BLOCKED} Try another network, or turn off a VPN or firewall that lets only its own server be asked for names.`,
  answering:
    "its name is published, but Cloudflare's edge doesn't answer there steadily yet, which has taken up to half a minute. If it goes on much longer, something on this network may be in the way.",
  untrusted: `this network seems to block the checks Terrarium makes: its name is published, but no secure connection can be made to it, as where a proxy, a VPN or an antivirus reads https on its way. ${BLOCKED} Try another network, or, if you trust what's in between, give Node its certificate in NODE_EXTRA_CA_CERTS.`
};

/** Each of `pending`, with why: those waiting on the same thing together. */
const whys = (pending: readonly Pending[]): string =>
  [...new Set(pending.map(({ awaiting }) => awaiting))]
    .map(
      (what) =>
        `${pending
          .filter((each) => each.awaiting === what)
          .map(({ host }) => host)
          .join(", ")}: ${WHY[what]}`
    )
    .join(" ");

/** What's thrown at whoever was opening a share that was stopped meanwhile, which is no failure. */
const STOPPED = new Error(
  "terrarium: the share was stopped before it was open."
);

const say = (message: string): void => {
  state.latest?.server.config.logger.info(inert(`terrarium: ${message}`), {
    timestamp: true
  });
};

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Say what went wrong, where nothing could catch it. */
const report = (
  { config: { logger } }: ViteDevServer,
  error: unknown
): void => {
  if (error !== STOPPED) {
    logger.error(inert(messageOf(error)), { timestamp: true });
  }
};

/** The share open now, if one is. */
export const current = (): Share | undefined => state.share;

/** Where the share's app is, if one is open. */
export const sharedAt = (): string | undefined => state.at;

/** An invitation, beside the dev server's addresses: the one secret of the share's ever printed, since it's for the developer to give out. */
const announce = ({ url, uses, expires }: Invitation): void => {
  const good =
    uses === Infinity
      ? "for anyone you admit"
      : uses === 1
        ? "once"
        : `${String(uses)} times`;
  const until =
    expires === Infinity
      ? "while the share is open"
      : `until ${new Date(expires).toLocaleTimeString()}`;

  state.latest?.server.config.logger.info(
    `  ${styleText("green", "➜")}  ${styleText("bold", "Shared")}: ${styleText("cyan", url)} ${styleText("dim", `(an invitation, good ${good}, ${until}: whoever you let in reaches the whole sandbox, and the project's source)`)}`
  );
};

/** Who `viewer` is, as the developer is told: their id, and the name they typed, if they gave one, which nothing checks. What anyone else wrote is quoted, so none of it passes for Terrarium's own words. */
const who = ({ id, identity }: Viewer): string =>
  `viewer ${id} (${identity.kind === "named" ? `${JSON.stringify(identity.name)}, as they typed it: not checked` : "anonymous"})`;

/** Everything there is to tell a viewer by. */
const described = (viewer: Viewer): string =>
  `${who(viewer)}, at ${viewer.from ?? "an address the tunnel didn't give"} as reported by the tunnel, in a browser that ${viewer.userAgent === undefined ? "doesn't say what it is" : `calls itself ${JSON.stringify(viewer.userAgent)}`}`;

const waiting = (): Viewer[] =>
  (state.share?.viewers() ?? []).filter((each) => each.state === "knocking");

/** What to press, or call, to decide on `viewer`: always who that is, since it's them it decides on. */
const choice = (viewer: Viewer): string =>
  state.pressable
    ? `Press a + enter to admit ${who(viewer)}, or d + enter to deny them.`
    : `Admit or deny ${who(viewer)} through the plugin's api: share.current.admit("${viewer.id}"), or .deny("${viewer.id}").`;

/** Ask about `viewer`, whom the shortcuts decide on from here until they're decided. */
const ask = (viewer: Viewer): void => {
  const others = waiting().length - 1;

  state.asked = { id: viewer.id, at: Date.now() };
  say(
    `${described(viewer)}, is asking to be let in${others > 0 ? `, the first of ${String(others + 1)} waiting` : ""}. ${choice(viewer)}`
  );
};

/** Ask about whoever has waited longest, unless someone is asked about already. */
const askNext = (): void => {
  const [next] = waiting();

  // One that's closing lets everyone go, and asks about nobody.
  if (state.asked === undefined && next && state.share?.state === "open") {
    ask(next);
  }
};

/** What a share tells of itself, said where the developer is looking. Never a cookie or a pass. */
const tell = (event: ShareEvent): void => {
  switch (event.type) {
    case "opened": {
      state.at = event.app;

      return;
    }
    case "closed": {
      // Closed by whoever holds it, rather than through here.
      if (state.share?.state === "closed") {
        state.share = undefined;
      }

      state.at = undefined;
      state.asked = undefined;
      say(
        "the share is closed: its tunnels are gone, and everyone it let in with them."
      );

      return;
    }
    case "slow": {
      say(
        `the share's address doesn't work yet: ${WHY[event.awaiting]} The invitation is printed here once it works.`
      );

      return;
    }
    case "preparing": {
      say(
        `not every account's PDS has an address that works yet, so whoever signs in at one of these before it does waits on a page that goes on to it by itself. ${whys(event.pending)}`
      );

      return;
    }
    case "unprepared": {
      say(
        `no address could be opened ahead of time for ${event.failed.map(({ host }) => host).join(", ")}, so one is opened when a viewer is first sent there, who then waits for it: ${messageOf(event.failed[0]?.error)}`
      );

      return;
    }
    case "unreachable": {
      // One given up on since the share is closing has nothing wrong with it.
      if (state.share?.state !== "open") {
        return;
      }

      say(
        `a viewer was sent to ${event.host}, which couldn't be given an address: ${messageOf(event.error)}`
      );

      return;
    }
    case "delayed": {
      say(
        `${who(event.viewer)} was sent to ${event.host}, whose address doesn't work yet: ${WHY[event.awaiting]} They're on a page that goes on to it by itself once it works.`
      );

      return;
    }
    case "knocking": {
      const asked = waiting().find(({ id }) => id === state.asked?.id);

      if (asked === undefined) {
        state.asked = undefined;
        askNext();
      } else {
        say(
          `${described(event.viewer)}, is waiting too, ${String(waiting().length)} in all. You're still asked about the first. ${choice(asked)}`
        );
      }

      return;
    }
    case "admitted": {
      say(
        `${who(event.viewer)} is in, until ${new Date(event.viewer.expires).toLocaleTimeString()}.`
      );
      break;
    }
    case "denied": {
      say(`${who(event.viewer)} was turned away.`);
      break;
    }
    case "revoked": {
      if (state.quiet !== true) {
        say(`${who(event.viewer)} was let go.`);
      }

      break;
    }
    case "expired": {
      say(`${who(event.viewer)} ran out of time.`);
      break;
    }
    default: {
      // Every kind of event is told above.
      event satisfies never;
    }
  }

  if (event.viewer.id === state.asked?.id) {
    state.asked = undefined;
  }

  if (state.quiet === true) {
    return;
  }

  askNext();
};

/** Share `host`'s dev server through cloudflared, and make and print an invitation once its address has been seen to work, however long that takes, unless the share is stopped first. */
export const startSharing = async (
  host: Host | undefined,
  config: ShareConfig
): Promise<Share> => {
  if (state.share !== undefined) {
    throw new Error(
      "terrarium: the dev server is shared already: stop that share first."
    );
  }

  if (host?.inside?.port() === undefined) {
    throw new Error(
      "terrarium: the dev server can be shared only once it's listening on a port of its own, which it never has in middleware mode."
    );
  }

  // A viewer's request is handed to the dev server as one of its own would be, and one that takes https and HTTP/2 reads its requests otherwise.
  if (host.server.config.server.https !== undefined) {
    throw new Error(
      "terrarium: a dev server with `server.https` set can't be shared yet. Take it out while you share: the address a viewer opens is https already."
    );
  }

  // Imported with what's made of it, so there's a share from here on, for another start to find and a stop to stop.
  const { share } = await import("./share");

  if (current() !== undefined) {
    return startSharing(host, config);
  }

  const opening = share({
    inside: () => state.host?.inside,
    ahead: () => state.host?.pdses ?? [],
    faces: async (given) => {
      const [{ through }, { cloudflared }, { answers, resolves }] =
        await Promise.all([
          import("./transport"),
          import("./cloudflared"),
          import("./resolving")
        ]);

      return through(
        cloudflared({ command: config.cloudflared, resolves, answers })
      )(given);
    },
    ...(config.approval !== undefined && { approval: config.approval }),
    ...(config.sessionExpiresIn !== undefined && {
      sessionExpiresIn: config.sessionExpiresIn
    }),
    on: tell
  });

  Object.assign(state, { share: opening, config, host, asked: undefined });
  say(
    "opening a tunnel to share the dev server: an invitation is printed here once its address works…"
  );

  try {
    await opening.open();

    if (opening.state !== "open") {
      throw STOPPED;
    }

    announce(opening.invite(config.invite));

    return opening;
  } catch (error) {
    if (current() !== opening) {
      throw STOPPED;
    }

    state.share = undefined;
    await opening.close();
    throw error;
  }
};

/** The share, if anyone can be invited to it: not while its address doesn't work yet, since whoever opened a link to it would be told there's no such place, and go on being told so for a while after there is. */
const inviting = (): Share => {
  const { share } = state;

  if (share?.state !== "open") {
    throw new Error(
      share?.state === "opening"
        ? "terrarium: the share's address doesn't work yet, so nobody can be invited to it: an invitation will be printed once it does."
        : "terrarium: nothing is shared, so nobody is invited."
    );
  }

  return share;
};

/** Take back every invitation still out, turn away everyone waiting, and print another: for a link that's got to someone it shouldn't have. */
export const replaceInvitation = (): Invitation => {
  const share = inviting();

  // By whatever link, one that's used up or out of date included: there's no telling who else has it.
  const gone = waiting();

  state.quiet = true;

  try {
    for (const invitation of share.invitations()) {
      invitation.revoke();
    }

    for (const { id } of waiting()) {
      share.revoke(id);
    }
  } finally {
    state.quiet = false;
  }

  say(
    `every invitation until now is no good any more${gone.length > 0 ? `, and ${String(gone.length)} who ${gone.length === 1 ? "was" : "were"} waiting ${gone.length === 1 ? "has" : "have"} been turned away` : ""}. Whoever was let in is still in.`
  );

  const invitation = share.invite(state.config?.invite);

  announce(invitation);

  return invitation;
};

export const stopSharing = async (): Promise<void> => {
  const { share } = state;

  state.share = undefined;
  await share?.close();
};

/** What a dev server was made from, which Vite makes the next from when it restarts: the very object, so no other server has it. */
const sourceOf = ({ server }: Host): object => server.config.inlineConfig;

/** A dev server that's been made, by a restart or not. One made in place of the share's own, whose options ask for the share as it is, would go on with it: another project's in the same process never would. */
export const made = (host: Host): void => {
  state.latest = host;
  state.heir =
    state.share !== undefined &&
    sourceOf(host) === state.source &&
    host.inside !== undefined &&
    host.wanted !== undefined &&
    host.server.config.server.https === undefined &&
    JSON.stringify(host.wanted) === JSON.stringify(state.config)
      ? host
      : undefined;
};

/** See `plugin`'s dev server through `restart`. */
export const restarting = async (
  plugin: object,
  restart: () => Promise<void>
): Promise<void> => {
  const { host, latest, source } = state;

  // One asked for while another is going on is the same to Vite.
  if (host?.plugin !== plugin || source !== undefined) {
    return restart();
  }

  state.heir = undefined;
  state.source = sourceOf(host);

  try {
    await restart();
  } finally {
    state.source = undefined;
    state.heir = undefined;

    // One that failed leaves the dev server there was, and what it made instead is nobody's.
    if (state.latest?.inside?.port() === undefined) {
      state.latest = latest;
    }

    // Whatever became of it, a share with nothing behind it is closed.
    if (state.host?.inside?.port() === undefined) {
      await stopSharing();
    }
  }
};

/** `plugin`'s dev server is closing: its share goes with it, unless it's a restart and the new server goes on with the share. */
export const closeWith = async (
  plugin: object,
  isRestart: boolean
): Promise<void> => {
  if (state.host?.plugin !== plugin) {
    return;
  }

  if (isRestart && state.heir !== undefined) {
    state.host = state.heir;
    state.heir = undefined;
    // For whoever the edited config added: the rest have theirs.
    state.share?.prepare();

    return;
  }

  await stopSharing();
};

/** Have no option open a share in this process, whose dev servers are for tests to run against: a run would open tunnels to the internet each time, with nobody there to admit anyone. The plugin's `api` still can. */
export const withholdSharing = (): void => {
  state.withheld = true;
};

/** Open the share a dev server's options ask for, once it's listening, unless one is open already. */
export const shareOnce = async (
  host: Host,
  config: ShareConfig
): Promise<void> => {
  if (state.share !== undefined || state.withheld === true) {
    return;
  }

  try {
    await startSharing(host, config);
  } catch (error) {
    report(host.server, error);
  }
};

/** Decide on whoever the terminal asked about: them, and nobody who has come to be first since. */
const decide = (how: "admit" | "deny"): void => {
  const viewer = waiting().find(({ id }) => id === state.asked?.id);

  if (viewer === undefined) {
    say("nobody is waiting to be let in.");
  } else if (Date.now() - (state.asked?.at ?? 0) < TOO_SOON) {
    say(`that was too soon to be about them. ${choice(viewer)}`);
  } else {
    state.share?.[how](viewer.id);
  }
};

/** How the dev server there is now is shared: after a restart, Vite goes on with the shortcuts of the one before. */
const configNow = (): ShareConfig => state.latest?.wanted ?? {};

/** The share's shortcuts, beside Vite's own in the terminal. What goes wrong is said there, not thrown at a terminal that can't catch it. */
const shortcuts = (): Array<CLIShortcut<ViteDevServer>> => {
  const keys: Array<{
    readonly key: string;
    readonly description: string;
    readonly run: () => unknown;
  }> = [
    {
      key: "s",
      description: "share the dev server through a tunnel, or stop sharing it",
      run: async () =>
        state.share === undefined
          ? startSharing(state.latest, configNow())
          : stopSharing()
    },
    {
      key: "i",
      description: "invite someone else to the share",
      run: () => {
        announce(inviting().invite(configNow().invite));
      }
    },
    {
      key: "n",
      description:
        "take back every invitation to the share, and make a new one",
      run: replaceInvitation
    },
    {
      key: "a",
      description: "admit whoever you were just asked about",
      run: () => {
        decide("admit");
      }
    },
    {
      key: "d",
      description: "deny whoever you were just asked about",
      run: () => {
        decide("deny");
      }
    }
  ];

  return keys.map(({ key, description, run }) => ({
    key,
    description,
    action: async (server) => {
      try {
        await run();
      } catch (error) {
        report(server, error);
      }
    }
  }));
};

/** Have the share's shortcuts go wherever Vite's go: into a terminal a person is at, when the CLI binds them, and nowhere for a dev server made by code. */
export const bindShortcuts = (server: ViteDevServer): void => {
  const bind = server.bindCLIShortcuts.bind(server);

  server.bindCLIShortcuts = (bound): void => {
    // As Vite decides whether to bind any.
    state.pressable = process.stdin.isTTY && (process.env["CI"] ?? "") === "";
    bind({
      ...bound,
      customShortcuts: [...(bound?.customShortcuts ?? []), ...shortcuts()]
    });
  };
};
