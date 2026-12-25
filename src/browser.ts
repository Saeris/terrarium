import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as v from "valibot";
import type { Unowned } from "./hosts";
import { inert } from "./inert";

/**
 * A browser on the sandbox, for a person rather than a test: Chrome (or another Chromium) started in a profile of its own, using the sandbox's proxy and trusting the certificates it makes, so `https://<name>.terrarium.test` sign-in pages and `.internal` apps load as they would on the network. Nothing is installed on the machine, and the person's everyday profile is untouched. The sandbox can be on another machine on the LAN.
 */

const candidates = (): string[] => {
  const { PROGRAMFILES, LOCALAPPDATA } = process.env;
  const x86 = process.env["PROGRAMFILES(X86)"];

  if (process.platform === "win32") {
    return [PROGRAMFILES, x86, LOCALAPPDATA].flatMap((root) =>
      root === undefined
        ? []
        : [
            join(root, "Google", "Chrome", "Application", "chrome.exe"),
            join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
            join(
              root,
              "BraveSoftware",
              "Brave-Browser",
              "Application",
              "brave.exe"
            )
          ]
    );
  }

  if (process.platform === "darwin") {
    return [
      "Google Chrome.app/Contents/MacOS/Google Chrome",
      "Chromium.app/Contents/MacOS/Chromium",
      "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "Brave Browser.app/Contents/MacOS/Brave Browser"
    ].map((app) => `/Applications/${app}`);
  }

  return [
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
    "microsoft-edge",
    "brave-browser"
  ].flatMap((binary) => [`/usr/bin/${binary}`, `/snap/bin/${binary}`]);
};

export interface BrowserOptions {
  /** The sandbox's control API, on this machine or another. */
  readonly control: string;
  /** The browser to start. The first Chrome, Edge, Brave or Chromium found when left out. */
  readonly chrome?: string | undefined;
  /** Its profile directory, kept between launches so sign-ins survive. One per sandbox in the system's temporary directory when left out. */
  readonly profile?: string | undefined;
  /** The page to open. */
  readonly page?: string | undefined;
}

export interface Launched {
  readonly chrome: string;
  readonly proxy: string;
  readonly profile: string;
}

const proxySchema = v.object({
  port: v.number(),
  spki: v.array(v.string()),
  ca: v.string(),
  /** Left out by a sandbox from before it could be told to refuse, whose proxy doesn't. */
  unowned: v.optional(v.picklist(["network", "refuse"]), "network")
});

/** What puts a Chromium on the sandbox: its proxy, and trust in the certificates the proxy makes (by their keys' hashes, which Chrome honours only in a profile of its own). */
export const chromeFlags = (
  proxy: string,
  spki: readonly string[]
): string[] => [
  `--proxy-server=${proxy}`,
  `--ignore-certificate-errors-spki-list=${spki.join(",")}`
];

/**
 * What keeps the browser's profile out of the person's own account. Edge signs a new profile in to the account Windows is signed in with, by itself, and syncs their settings, startup pages and site permissions into it, so a browser told to trust the proxy's certificates would carry their account's session: `msImplicitSignin` is the feature that does it, which Microsoft documents only as the `ImplicitSignInEnabled` policy. Chrome signs a profile in only when a person signs in to Google in it, and `--disable-sync` keeps that, or any sign-in, from syncing anything. Chromium uses only the last `--disable-features` it's given, so this is the only one.
 */
const ANONYMOUS = [
  "--disable-features=msImplicitSignin",
  "--disable-sync"
] as const;

/** The sandbox's proxy for browsers, at the host its control API was reached by, with the hashes of the keys its certificates are made with, its authority's certificate, and what it does with what the sandbox doesn't own. */
export const proxyOf = async (
  control: string
): Promise<{
  proxy: string;
  spki: string[];
  ca: string;
  unowned: Unowned;
}> => {
  const response = await fetch(`${control}/proxy`).catch((error: unknown) => {
    throw new Error(
      `No sandbox at ${control} (${String(error)}). Start one with \`terrarium start\`, or pass --url.`,
      { cause: error }
    );
  });

  if (!response.ok) {
    throw new Error(
      `The sandbox at ${control} has no proxy for browsers: ${inert(await response.text())}`
    );
  }

  const { port, ...rest } = v.parse(proxySchema, await response.json());

  return {
    proxy: `http://${new URL(control).hostname}:${String(port)}`,
    ...rest
  };
};

export const openBrowser = async ({
  control,
  chrome,
  profile,
  page
}: BrowserOptions): Promise<Launched> => {
  const { proxy, spki } = await proxyOf(control);
  const { hostname, port } = new URL(proxy);
  const binary = chrome ?? candidates().find((path) => existsSync(path));

  if (binary === undefined) {
    throw new Error(
      "Found no Chrome, Edge, Brave or Chromium. Pass --chrome with the path to one, or set CHROME_PATH."
    );
  }

  if (!existsSync(binary)) {
    throw new Error(`There's no browser at ${binary}.`);
  }

  // Each user's own, since on Linux the temporary directory is everyone's. Windows gives each user one, and has no user IDs.
  const profiles = join(
    tmpdir(),
    process.getuid === undefined
      ? "terrarium-browser"
      : `terrarium-browser-${String(process.getuid())}`
  );
  const directory =
    profile ??
    join(profiles, `${hostname}-${port}`.replaceAll(/[^\w.-]/gu, "-"));

  await mkdir(directory, { recursive: true });

  if (profile === undefined) {
    // It's signed in to the sandbox's accounts. Fails if another user made the directory first, who could read the profile or put something in it.
    await chmod(profiles, 0o700);
  }

  const child = spawn(
    binary,
    [
      // A profile of its own, which also keeps the sandbox out of the person's everyday one.
      `--user-data-dir=${directory}`,
      ...ANONYMOUS,
      ...chromeFlags(proxy, spki),
      "--no-first-run",
      "--no-default-browser-check",
      page ?? "about:blank"
    ],
    { detached: true, stdio: "ignore" }
  );

  child.unref();

  return { chrome: binary, proxy, profile: directory };
};
