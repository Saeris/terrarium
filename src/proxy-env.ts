import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates } from "node:tls";
import type { Unowned } from "./hosts";

/**
 * What `terrarium run --proxy` puts in a command's environment, for the programs in it that nothing preloads: a Go or Python test suite, a script with `curl`. Such a program reaches the sandbox at the network's addresses through its proxy, as a browser does, if it takes its proxy and the certificates it trusts from the environment.
 */

/** Where programs look for a proxy: by the scheme of what they ask for (aiohttp and curl look for a WebSocket's by its own), then the one for the rest. */
const PROXIES = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "WS_PROXY",
  "WSS_PROXY",
  "ALL_PROXY"
] as const;

/**
 * Where programs look for a file of the certificates they trust. Each is documented by what reads it: `SSL_CERT_FILE` by OpenSSL, and so Python's `ssl`, by Go and by curl; `CURL_CA_BUNDLE` by curl, which prefers it, and by Python's requests; `REQUESTS_CA_BUNDLE` by requests; `NODE_EXTRA_CA_CERTS` by Node, for an HTTP client that takes its proxy from the environment, whose connections through it the preload doesn't see; `DENO_CERT` by Deno. All but the last two trust that file instead of what they'd trust otherwise.
 *
 * Not git's, npm's or cargo's own: they ask the sandbox nothing, and what goes elsewhere is tunnelled, with its own certificate.
 */
const TRUSTED = [
  "SSL_CERT_FILE",
  "CURL_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE",
  "NODE_EXTRA_CA_CERTS",
  "DENO_CERT"
] as const;

/** Every certificate trusted already: by Node, by the system, and in the files the environment names. */
const trustedAlready = (): string[] => {
  const named = TRUSTED.flatMap((name) => {
    const file = process.env[name];

    if (file === undefined || file === "") {
      return [];
    }

    try {
      return [readFileSync(file, "utf8")];
    } catch (error) {
      throw new Error(
        `${name} names ${file}, which can't be read as a file of certificates, so --proxy can't add the sandbox's to them.`,
        { cause: error }
      );
    }
  });

  return [
    ...getCACertificates("default"),
    ...getCACertificates("system"),
    ...named
  ];
};

/** What the variables say, and the directory of the files they name, which is the caller's to remove. */
export interface ProxyEnv {
  readonly env: Readonly<Record<string, string>>;
  readonly dir: string;
}

/** Make the files, in a temporary directory of their own, and the variables that name them. Synchronous, so a run can't be cut short between the directory being made and whoever removes it knowing of it. */
export const proxyEnv = ({
  control,
  proxy,
  ca,
  unowned
}: {
  readonly control: string;
  readonly proxy: string;
  readonly ca: string;
  readonly unowned: Unowned | undefined;
}): ProxyEnv => {
  const trusted = trustedAlready();
  const dir = mkdtempSync(join(tmpdir(), "terrarium-ca-"));
  const [own, bundle] = [join(dir, "ca.pem"), join(dir, "bundle.pem")];

  writeFileSync(own, ca);
  writeFileSync(
    bundle,
    `${[...new Set([...trusted, ca].map((each) => each.trim()))].join("\n")}\n`
  );

  const direct = [
    "localhost",
    "127.0.0.1",
    "::1",
    // The sandbox's own ports, wherever it is.
    new URL(control).hostname.replaceAll(/^\[|\]$/gu, ""),
    // What the environment already keeps off a proxy, unless nothing outside is to be reached: each would be a way past the refusal.
    ...(unowned === "refuse"
      ? []
      : [process.env["NO_PROXY"], process.env["no_proxy"]]
          .flatMap((list) => list?.split(",") ?? [])
          .map((host) => host.trim())
          .filter(Boolean))
  ];
  const all = {
    ...Object.fromEntries(PROXIES.map((name) => [name, proxy])),
    NO_PROXY: [...new Set(direct)].join(",")
  };

  return {
    env: {
      ...all,
      // In lower case too: curl reads `http_proxy` in no other.
      ...Object.fromEntries(
        Object.entries(all).map(([name, value]) => [name.toLowerCase(), value])
      ),
      ...Object.fromEntries(TRUSTED.map((name) => [name, bundle])),
      TERRARIUM_CA_FILE: own
    },
    dir
  };
};
