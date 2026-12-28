import type * as BuildOutputUtils from "@cloudflare/build-output-utils";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, readFile } from "node:fs/promises";
import { createRequire, findPackageJSON } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseEnv, promisify } from "node:util";
import { Miniflare, resolveLocalBindings, type WorkerOptions } from "miniflare";
import { codeOf } from "./files";
import { once } from "./lifetime";
import { waitForLock } from "./lock";
import { mount, outbound, type OutboundOptions } from "./miniflare";
import { temporaryDirectory } from "./temporary";
import type { Terrarium } from "./terrarium";

/**
 * A Cloudflare Workers app inside the sandbox, from its `cloudflare.config.ts`: built by the project's own `cf build`, as `cf deploy` builds it, run under Miniflare with Terrarium as its network, and mounted at a sandbox host, so pages and PDSes reach it there. Its bindings, Durable Objects and assets come from the build.
 *
 *     const app = await startCfApp(terrarium, {
 *       project: "apps/web",
 *       host: "app.example.internal",
 *       vars: { PUBLIC_ORIGIN: "https://app.example.internal" }
 *     });
 *
 * `.internal` for an app that's an OAuth client: atproto's OAuth libraries won't accept a client at `.test`.
 *
 * `cf build` writes to the project's own `.cloudflare` directory, and has no setting for another: starting an app replaces the build that was there. Apps started from one project take turns to build, those that other processes start included, such as test files Vitest runs side by side, and each keeps what it was built as, whatever is built after it. What orders processes is a file in that directory, `terrarium.lock`, naming the one that's building. A `cf build` or `cf dev` run by hand takes no notice of it, so shouldn't be started in the project meanwhile.
 *
 * The secrets the config declares (`bindings.secret()`) are read as `cf dev` reads them, for the mode the app is built in: from `.dev.vars.<mode>`, or else `.dev.vars`, or, with neither, from this process's environment and then `.env.<mode>.local`, `.env.<mode>`, `.env.local` and `.env`. One that's nowhere is left out, with a warning. Two things `cf dev` may do aren't done here: anything in those files that the config doesn't declare as a secret is ignored, where `cf dev` through Wrangler also puts it over the config's variables, and gives the Worker all of it when the config declares no secrets; and a `$NAME` inside a `.env` value is left as it is. What the Worker needs beyond that goes in `vars`.
 */

export interface CfAppOptions extends OutboundOptions {
  /** The app's directory, where its `cloudflare.config.ts` is. A directory rather than the file, because `cf` takes no other name for it: it builds the project it's run in. */
  readonly project: string;
  /** Where in the sandbox it's served: a `.test` or `.internal` host. */
  readonly host: string;
  /** Variables over the config's and its secrets, such as the origin the app believes it's served at. The config needn't declare them. */
  readonly vars?: Readonly<Record<string, string>>;
  /** The mode to build it in, as `cf build --mode` takes it. Left out, it's the one `cf deploy` builds in. */
  readonly mode?: string | undefined;
}

export interface CfApp extends AsyncDisposable {
  /** Where pages and PDSes reach it. */
  readonly url: string;
  readonly miniflare: Miniflare;
  /** Take it out of the sandbox and stop it, as the end of an `await using` scope does. The project's build is left where `cf` put it. Disposing again waits on the first. */
  dispose(): Promise<void>;
}

type WorkerConfig = WorkerOptions["config"];

const run = promisify(execFile);

/** Each project's last build in this process, under way or done. */
const builds = new Map<string, Promise<unknown>>();

/** Do `work` once whatever was asked of the same project before it has ended, well or not. */
const inTurn = async <T>(
  project: string,
  work: () => Promise<T>
): Promise<T> => {
  const before = builds.get(project);
  const turn = (async (): Promise<T> => {
    try {
      await before;
    } catch {
      // Its own caller is told.
    }

    return work();
  })();

  builds.set(project, turn);

  return turn;
};

/** Build the project, and take what's needed of the build before another replaces it: its modules in memory, and its assets, which Miniflare serves from disk, copied to `dir`. */
const build = async (
  project: string,
  mode: string | undefined,
  dir: string
): Promise<{ config: WorkerConfig; mode: string | undefined }> => {
  const config = join(project, "cloudflare.config.ts");

  // Without one, `cf build` would set the project up for Cloudflare, installing packages and writing files.
  if (!existsSync(config)) {
    throw new Error(`There's no cloudflare.config.ts in ${project}.`);
  }

  const output = join(project, ".cloudflare");

  await mkdir(output, { recursive: true });

  // Other processes' turns: held until what's needed of the build is taken. A build replaces only what's its own in there.
  // oxlint-disable-next-line eslint/no-unused-vars -- held for its scope, which is what `using` is for.
  using _turn = await waitForLock(join(output, "terrarium.lock"));

  // cf resolved from the app, so it's built with the version it deploys with, and its build read by the reader that version uses, found through its manifest since it exports nothing to `require`.
  const cf = createRequire(config).resolve("cf/package.json");
  const reader = findPackageJSON("@cloudflare/build-output-utils", cf);

  if (reader === undefined) {
    throw new Error(`cf's @cloudflare/build-output-utils isn't installed.`);
  }

  const { readBuildOutput }: typeof BuildOutputUtils = await import(
    pathToFileURL(join(dirname(reader), "dist", "index.mjs")).href
  );

  await run(
    process.execPath,
    [
      join(dirname(cf), "bin", "cf"),
      "build",
      ...(mode === undefined ? [] : ["--mode", mode])
    ],
    {
      cwd: project,
      env: {
        ...process.env,
        // A test runner's `test` would be written into the bundle, where a deploy's has `production`.
        NODE_ENV: undefined,
        // Nothing a sandbox does touches the network: neither to count this as someone using the CLI, nor to ask Cloudflare what `request.cf` should say, for the Miniflare a build runs to generate types.
        CF_SEND_TELEMETRY: "false",
        WRANGLER_SEND_METRICS: "false",
        CLOUDFLARE_CF_FETCH_ENABLED: "false"
      }
    }
  );

  const { rootConfig, workers } = await readBuildOutput(project);
  const { bundleDir, assetsDir } = workers.default;
  const { manifest, assets, ...worker } = workers.default.config;

  if (bundleDir === undefined || manifest === undefined) {
    throw new Error(`cf built no Worker for ${project}.`);
  }

  const modules = await Promise.all(
    Object.entries(manifest.modules).map(async ([name, { type }]) => {
      const contents = await readFile(join(bundleDir, name));

      return [
        name,
        {
          type,
          contents:
            type === "wasm" || type === "data"
              ? new Uint8Array(contents)
              : contents.toString()
        }
      ] as const;
    })
  );

  if (assetsDir !== undefined) {
    await cp(assetsDir, dir, { recursive: true });
  }

  return {
    config: {
      ...worker,
      manifest: {
        mainModule: manifest.mainModule,
        modulesRoot: bundleDir,
        modules: Object.fromEntries(modules)
      },
      ...(assetsDir !== undefined && {
        assets: { ...assets, directory: dir, hasUserWorker: true }
      })
    },
    mode: rootConfig.buildContext.mode
  };
};

/** The variables a file sets, if it's there. */
const readVars = async (
  file: string
): Promise<NodeJS.Dict<string> | undefined> => {
  try {
    return parseEnv(await readFile(file, "utf8"));
  } catch (error) {
    if (codeOf(error) === "ENOENT") {
      return undefined;
    }

    throw error;
  }
};

/** Every variable `sources` set, a later one's over an earlier's. */
const merged = (
  ...sources: Array<NodeJS.Dict<string> | undefined>
): Record<string, string> =>
  Object.fromEntries(
    sources
      .flatMap((source) => Object.entries(source ?? {}))
      .flatMap(([name, value]) =>
        value === undefined ? [] : [[name, value] as const]
      )
  );

/** The project's local values for its secrets: the `.dev.vars` file's, where there is one, and those of its `.env` files under this process's environment. */
const localValues = async (
  project: string,
  mode: string | undefined
): Promise<{
  devVars?: Record<string, string>;
  localEnv: Record<string, string>;
}> => {
  const [devVars, forMode, env, local, envForMode, localForMode] =
    await Promise.all(
      [
        ".dev.vars",
        mode === undefined ? undefined : `.dev.vars.${mode}`,
        ".env",
        ".env.local",
        mode === undefined ? undefined : `.env.${mode}`,
        mode === undefined ? undefined : `.env.${mode}.local`
      ].map(async (name) =>
        name === undefined ? undefined : readVars(join(project, name))
      )
    );
  const chosen = forMode ?? devVars;

  return {
    ...(chosen && { devVars: merged(chosen) }),
    localEnv: merged(env, local, envForMode, localForMode, process.env)
  };
};

export const startCfApp = async (
  terrarium: Terrarium,
  { project, host, vars = {}, mode, unowned = "network" }: CfAppOptions
): Promise<CfApp> => {
  const root = resolve(project);
  await using starting = new AsyncDisposableStack();
  const assets = starting.use(await temporaryDirectory());
  const built = await inTurn(root, async () => build(root, mode, assets.path));
  const env = resolveLocalBindings(
    {
      ...built.config.env,
      ...Object.fromEntries(
        Object.entries(vars).map(([name, value]) => [
          name,
          { type: "text", value }
        ])
      )
    },
    {
      workerName: built.config.name,
      ...(await localValues(root, built.mode)),
      // Only for the warning about a secret that's nowhere, to name the files it could be in.
      mode: built.mode ?? "<mode>",
      remoteBindings: false,
      logger: console
    }
  );
  const miniflare = new Miniflare({
    workers: [
      {
        config: { ...built.config, env },
        dev: {
          outboundService: {
            type: "fetcher",
            handler: outbound(terrarium, { unowned })
          }
        }
      }
    ],
    // Miniflare's own fixed `request.cf`, the same on every machine, rather than one it asks Cloudflare for.
    cf: false,
    // Nor is it listed for the other Workers this machine runs, or bound to them.
    enableDevRegistry: false
  });

  starting.defer(async () => miniflare.dispose());
  await miniflare.ready;
  starting.use(mount(terrarium, host, miniflare));

  const running = starting.move();
  const dispose = once(async () => running.disposeAsync());

  return {
    url: `https://${host}`,
    miniflare,
    dispose,
    [Symbol.asyncDispose]: dispose
  };
};
