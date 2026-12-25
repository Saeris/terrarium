/**
 * The reference PDS (`@atproto/pds`), in a process of its own that `@saeris/terrarium/register` points at the sandbox: every request it makes to the network's addresses reaches the sandbox instead, and anything else is refused. Configured entirely by its `PDS_*` environment, as the PDS's own distribution is. Says it's ready with one line of JSON on stdout.
 *
 * Not part of the public API: `src/engines/reference.ts` starts it.
 */

import { registerHooks } from "node:module";
import { EXIT_PORT_IN_USE } from "./engines/reference-names";

// What it writes is its accounts' keys, sessions and password hashes: this user's alone to read. Windows has no such modes, and ignores it.
process.umask(0o077);

/** The two modules that make a path from a DID, whose colons Windows won't have in a file name. */
const NAMES_PATHS_BY_DID =
  /\/@atproto\/pds\/dist\/(?:actor-store\/actor-store|disk-blobstore)\.js$/u;

/** Their `path`, with each DID (or `did:key`) written with underscores for colons. The same every time, so a restart finds what it wrote. */
const WINDOWS_PATH = `data:text/javascript,${encodeURIComponent(
  `import path from "node:path"; export default { ...path, join: (...parts) => path.join(...parts.map((part) => typeof part === "string" && part.startsWith("did:") ? part.replaceAll(":", "_") : part)) };`
)}`;

// The reference PDS keeps each account under a directory named after its DID, which works everywhere it's deployed, but not on Windows.
if (process.platform === "win32") {
  registerHooks({
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);

      if (!NAMES_PATHS_BY_DID.test(url) || loaded.source === undefined) {
        return loaded;
      }

      const source =
        typeof loaded.source === "string"
          ? loaded.source
          : new TextDecoder().decode(loaded.source);

      return {
        ...loaded,
        source: source
          .replace(
            "import path from 'node:path';",
            `import path from '${WINDOWS_PATH}';`
          )
          // At the spaces beta (0.6.1, not the alpha) the actor store fsyncs the directory an account's new #atproto_kem key file lands in, so the entry survives a crash, and Windows refuses to fsync a directory (EPERM), which fails createAccount. A sandbox's state needn't survive a power cut, so it's left out; the key file itself is still synced.
          .replace("await dirHandle.sync();", "")
      };
    }
  });
}

const { PDS, envToCfg, envToSecrets, readEnv } =
  await import("@atproto/pds").catch((error: unknown) => {
    throw new Error(
      `The reference PDS isn't installed: add @atproto/pds at the spaces beta Terrarium supports, ^0.6.1 (${String(error)}).`,
      { cause: error }
    );
  });

const env = readEnv();
const pds = await PDS.create(envToCfg(env), envToSecrets(env));

/** Headers as undici takes them: an object, or a flat array of names and values. A header whose value is undefined isn't sent, as undici sends none: the PDS names `content-encoding` and others for every request it proxies, undefined where the app's request had none, and a host that refuses any `content-encoding` but `identity` refused the string "undefined". */
const headersOf = (headers: unknown): Record<string, string> => {
  if (Array.isArray(headers)) {
    const pairs: Record<string, string> = {};

    for (let at = 0; at < headers.length; at += 2) {
      if (headers[at + 1] !== undefined) {
        pairs[String(headers[at])] = String(headers[at + 1]);
      }
    }

    return pairs;
  }

  return typeof headers === "object" && headers !== null
    ? Object.fromEntries(
        Object.entries(headers)
          .filter(([, value]) => value !== undefined)
          .map(([name, value]) => [name, String(value)])
      )
    : {};
};

const sandbox = new URL(process.env["TERRARIUM_URL"] ?? "http://127.0.0.1");

// What it proxies for an app (`atproto-proxy`, to a group host or any service a DID document names) goes out through undici with an agent of its own, which the preloaded interception never sees: handed to the sandbox's control API instead, as every other request of its is.
Object.assign(pds.ctx, {
  proxyAgent: pds.ctx.proxyAgent.compose(
    (dispatch) =>
      (options, handler): boolean =>
        dispatch(
          {
            ...options,
            origin: sandbox.origin,
            path: "/_proxy",
            headers: {
              ...headersOf(options.headers),
              "x-terrarium-url": new URL(options.path, options.origin).href
            }
          },
          handler
        )
  )
});
const listen = pds.app.listen.bind(pds.app);

// It's given only a port, which on its own is every address this machine has, the LAN's included: it listens where the sandbox does instead.
Object.assign(pds.app, {
  listen: (port: number) =>
    listen(port, process.env["TERRARIUM_REFERENCE_HOST"] ?? "127.0.0.1")
});

const server = await pds.start().catch((error: unknown) => {
  // Said by how it ends, which Terrarium can tell from anything the PDS prints.
  if (
    error instanceof Error &&
    "code" in error &&
    error.code === "EADDRINUSE"
  ) {
    process.exit(EXIT_PORT_IN_USE);
  }

  throw error;
});
const address = server.address();

console.log(
  JSON.stringify({
    ready: true,
    port: typeof address === "object" ? address?.port : undefined
  })
);

const stop = async (): Promise<void> => {
  await pds.destroy();
  process.exit(0);
};

process.once("SIGTERM", () => void stop());
process.once("SIGINT", () => void stop());
// Gone with the sandbox that started it, even if that one died without saying so.
process.stdin.on("end", () => void stop());
process.stdin.resume();
