import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  compileModuleRules,
  convertV4MiniflareOptions,
  Miniflare,
  testRegExps
} from "miniflare";
import type * as Wrangler from "wrangler";
import { once } from "./lifetime";
import { mount, outbound, type OutboundOptions } from "./miniflare";
import type { Terrarium } from "./terrarium";

/**
 * A Cloudflare Workers app inside the sandbox, from its Wrangler config: bundled as `wrangler deploy` bundles it, run under Miniflare with Terrarium as its network, and mounted at a sandbox host, so pages and PDSes reach it there. Its bindings, Durable Objects, assets and `.dev.vars` come from the config, as `wrangler dev` reads them.
 *
 *     const app = await startWranglerApp(terrarium, {
 *       config: "apps/web/wrangler.jsonc",
 *       host: "app.example.internal",
 *       vars: { PUBLIC_ORIGIN: "https://app.example.internal" }
 *     });
 *
 * `.internal` for an app that's an OAuth client: atproto's OAuth libraries won't accept a client at `.test`.
 */

export interface WranglerAppOptions extends OutboundOptions {
  /** The app's `wrangler.jsonc` (or `.json`, `.toml`). */
  readonly config: string;
  /** Where in the sandbox it's served: a `.test` or `.internal` host. */
  readonly host: string;
  /** Variables over the config's and `.dev.vars`', such as the origin the app believes it's served at. */
  readonly vars?: Readonly<Record<string, string>>;
}

export interface WranglerApp extends AsyncDisposable {
  /** Where pages and PDSes reach it. */
  readonly url: string;
  readonly miniflare: Miniflare;
  /** Take it out of the sandbox, stop it, and remove its bundle, as the end of an `await using` scope does. Disposing again waits on the first. */
  dispose(): Promise<void>;
}

const run = promisify(execFile);

export const startWranglerApp = async (
  terrarium: Terrarium,
  { config, host, vars = {}, unowned = "network" }: WranglerAppOptions
): Promise<WranglerApp> => {
  // Wrangler resolved from the app, so it bundles with the version the app is built with.
  const appRequire = createRequire(resolve(config));
  const wrangler: typeof Wrangler = await import(
    pathToFileURL(appRequire.resolve("wrangler")).href
  );
  const outdir = await mkdtemp(join(tmpdir(), "terrarium-app-"));

  await run(
    process.execPath,
    [
      join(
        dirname(appRequire.resolve("wrangler/package.json")),
        "bin",
        "wrangler.js"
      ),
      "deploy",
      "--dry-run",
      "--config",
      resolve(config),
      "--outdir",
      outdir
    ],
    { cwd: resolve(config, "..") }
  );

  const entry = (await readdir(outdir)).find(
    (file) => file.endsWith(".js") || file.endsWith(".mjs")
  );

  if (entry === undefined) {
    throw new Error(`Wrangler bundled nothing for ${config}.`);
  }

  // Wrangler writes what the bundle imports but doesn't inline (WebAssembly, text, data, and modules its rules keep apart) beside it, and Miniflare runs only the modules it's handed: each goes as the kind the config's module rules make it, as `wrangler deploy` uploads it. Miniflare 5 takes no module rules of its own.
  const {
    workerOptions: { modulesRules = [], ...workerOptions }
  } = wrangler.unstable_getMiniflareWorkerOptions(resolve(config));
  const rules = compileModuleRules(modulesRules);
  const modules = (await readdir(outdir, { recursive: true })).flatMap(
    (file) => {
      const type = rules.find(({ include }) =>
        testRegExps(include, file.split(sep).join("/"))
      )?.type;

      return file === entry || type === undefined
        ? []
        : [{ type, path: join(outdir, file) }];
    }
  );
  const miniflare = new Miniflare(
    convertV4MiniflareOptions({
      ...workerOptions,
      modules: [{ type: "ESModule", path: join(outdir, entry) }, ...modules],
      modulesRoot: outdir,
      bindings: Object.fromEntries([
        ...Object.entries(workerOptions.bindings ?? {}),
        ...Object.entries(vars)
      ]),
      // Miniflare's own fixed `request.cf`, the same on every machine, rather than one it asks Cloudflare for.
      cf: false,
      outboundService: outbound(terrarium, { unowned })
    })
  );

  await miniflare.ready;

  const unmount = mount(terrarium, host, miniflare);
  const dispose = once(async () => {
    unmount();
    await miniflare.dispose();
    await rm(outdir, { recursive: true, force: true });
  });

  return {
    url: `https://${host}`,
    miniflare,
    dispose,
    [Symbol.asyncDispose]: dispose
  };
};
