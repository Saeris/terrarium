/**
 * A project's Vite dev server, in a process of its own, for its Vitest tests: started as `vite dev` starts it, with the Terrarium plugin its config has, and closed when the process that started it lets go of it, so neither it nor its sandbox outlives the run. It says once, over IPC, where it and the sandbox are.
 *
 * Not part of the public API: `src/vitest-setup.ts` starts it.
 */

import { rm } from "node:fs/promises";
import * as v from "valibot";
import { createServer } from "vite";
import { loadConfig, PLUGIN_NAME, type TerrariumPlugin } from "./config";
import { controlUrl, inCi, isolate, isRunning } from "./server";
import { withholdSharing } from "./sharing";

withholdSharing();

const { config, fresh } = v.parse(
  v.object({ config: v.exactOptional(v.string()), fresh: v.array(v.string()) }),
  JSON.parse(process.argv[2] ?? "{}")
);
const options = await loadConfig(config);

if (options === undefined) {
  throw new Error(
    `There's no Terrarium plugin (@saeris/terrarium/vite) in ${config ?? "a Vite config"} in ${process.cwd()}.`
  );
}

const told = process.env["TERRARIUM_URL"];

// The plugin would start one where its options say instead, and the tests would be run against what nobody asked for.
if (told !== undefined && !(await isRunning(told))) {
  throw new Error(
    `TERRARIUM_URL is ${told}, but no Terrarium sandbox answers there: start it first, or leave TERRARIUM_URL out to have one started for the tests.`
  );
}

/** Whether to use no sandbox but one started here: what's running at the usual address of a CI machine may be another job's. */
const own = told === undefined && inCi();

if (own) {
  isolate();
}

const app = options.app === undefined ? {} : { app: `https://${options.app}` };

/** Where the sandbox at `control` has the app running, if it does. */
const inside = async (control: string): Promise<string | undefined> =>
  v
    .parse(
      v.array(v.object({ host: v.string(), url: v.string() })),
      await (await fetch(`${control}/apps`)).json()
    )
    .find(({ host }) => host === options.app?.toLowerCase())?.url;

/** Whether anything answers there: a dev server that was killed is still among the sandbox's apps. */
const answers = async (url: string): Promise<boolean> => {
  try {
    await (await fetch(url, { redirect: "manual" })).body?.cancel();

    return true;
  } catch {
    return false;
  }
};

/** Tell the process that started this one, and wait until it's been told. */
const say = async (
  url: string,
  control: string,
  already: boolean
): Promise<void> =>
  new Promise((resolve) => {
    process.send?.(
      { terrarium: "started", server: { url, control, ...app }, already },
      () => {
        resolve();
      }
    );
  });

const start = async (): Promise<void> => {
  const server = await createServer(
    config === undefined ? {} : { configFile: config }
  );
  const close = async (): Promise<void> => {
    await server.close();
    process.exit(0);
  };

  // The run is over, or the process running it is gone. It may have gone already.
  process.once("disconnect", () => void close());

  if (!process.connected) {
    await close();
  }

  await server.listen();

  const plugin = server.config.plugins.find(
    (each): each is TerrariumPlugin => each.name === PLUGIN_NAME
  );
  const local = server.resolvedUrls?.local[0];

  if (plugin === undefined || local === undefined) {
    throw new Error(
      "The dev server is listening, but without the Terrarium plugin or an address on this machine."
    );
  }

  await plugin.api?.entered();

  const control = await plugin.api?.control();

  if (control === undefined) {
    throw new Error("The dev server is listening, but it has no sandbox.");
  }

  const { origin, port } = new URL(local);
  const there = options.app === undefined ? undefined : await inside(control);

  // The plugin says why on stderr, and leaves the dev server running.
  if (
    options.app !== undefined &&
    (there === undefined || new URL(there).port !== port)
  ) {
    throw new Error(
      `The dev server didn't go inside the sandbox at ${control}.`
    );
  }

  await say(origin, control, false);
};

const usual = controlUrl(options);
const running = !own && (await isRunning(usual));
const already = running ? await inside(usual) : undefined;

if (already !== undefined && (await answers(already))) {
  await say(already, usual, true);
  process.exit(0);
}

if (!running) {
  await Promise.all(
    fresh.map(async (dir) => rm(dir, { recursive: true, force: true }))
  );
}

try {
  await start();
} catch (error) {
  // Anything it left listening would hold the process open.
  console.error(error);
  process.exit(1);
}
