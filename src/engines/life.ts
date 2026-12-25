/**
 * Where a PDS or group host is in its life, once its process is there: `starting` until Jetstream follows its firehose, then `running`. A firehose that drops makes it `reconnecting`, and `running` again once it's followed, or `lost` if it can't be: it may still answer, but Jetstream no longer hears of it. `crashed` is its process ending on its own, which nothing brings back: a `workerd` that dies isn't, since Miniflare starts it again. `stopping` and `stopped` are the sandbox's doing.
 */
export type Life =
  | { readonly state: "starting" }
  /** `tries` is how often its firehose has been asked for again since it last said anything. */
  | { readonly state: "running"; readonly tries: number }
  | { readonly state: "reconnecting"; readonly tries: number }
  | { readonly state: "lost" }
  /** `why` says how it ended, and the last of what it printed. */
  | { readonly state: "crashed"; readonly why: string }
  | { readonly state: "stopping" }
  | { readonly state: "stopped" };

/** What each may become. */
const NEXT: Readonly<Record<Life["state"], ReadonlyArray<Life["state"]>>> = {
  starting: ["running", "crashed", "stopping"],
  running: ["running", "reconnecting", "crashed", "stopping"],
  reconnecting: ["reconnecting", "running", "lost", "crashed", "stopping"],
  lost: ["crashed", "stopping"],
  crashed: ["stopping"],
  stopping: ["stopped"],
  stopped: []
};

/** What has a life, and what the event log calls it. */
export interface Living {
  readonly component: string;
  life: Life;
}

/** Move it on to `next`: the only way its state changes, and refused when it can't come next. */
export const become = (living: Living, next: Life): void => {
  const { component, life } = living;

  if (!NEXT[life.state].includes(next.state)) {
    throw new Error(
      `${component} is ${life.state}, so it can't be ${next.state}.`
    );
  }

  living.life = next;
};
