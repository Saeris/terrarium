/**
 * Vite's own paths that act on the machine a dev server runs on rather than answer from it: it has just this one, which opens a file in the developer's editor. Its middleware takes any case, and whatever follows a slash or a dot.
 *
 * It answers whoever asks at this machine, which inside the sandbox isn't only the developer: a PDS fetches an OAuth client's metadata from whatever address of the sandbox's a sign-in names, so anyone who can start one can have it ask for this. So it's only for the app's own page, open in a browser that reaches the sandbox itself. The sandbox knows by what way each request came to it, and lets none on from a server's (`isBrowsers`). A browser says besides where a request came from, in `Sec-Fetch-Site`, which no page can write (`isOwnPage`). That alone wouldn't do: a server that passes on the headers it's given, as Cirrus's service proxy does, passes on that one too.
 */
const ACTS_HERE = /\/__open-in-editor(?:[/.]|$)/iu;

/** Whether `target`, a request's path and query, is one of them, however it's written: as it is, decoded, or as a URL reads it, which takes a backslash for a slash and follows its dots. */
export const actsHere = (target: string): boolean => {
  const [path = ""] = target.split("?");
  const read = [path];

  try {
    read.push(decodeURIComponent(path));
  } catch {
    // Not one that decodes.
  }

  for (const each of read.slice()) {
    // Joined, not resolved, so two slashes aren't taken for another address.
    const url = `http://localhost${each}`;

    if (URL.canParse(url)) {
      read.push(new URL(url).pathname);
    }
  }

  return read.some((each) => ACTS_HERE.test(each));
};

/** Whether a request that says `site` in `Sec-Fetch-Site` is one of the app's own page's, open in a browser. */
export const isOwnPage = (site: string | null | undefined): boolean =>
  site === "same-origin";

/** The ways into the sandbox that a browser's own requests come by, as the event log names them: its proxy for browsers, and Playwright. */
const BROWSERS: ReadonlySet<string | undefined> = new Set([
  "proxy",
  "playwright"
]);

/** Whether a request that came to the sandbox by way of `from` is a browser's, rather than one of its own servers' (`pds:alice`, `host:groups`) or an app's server code (`preload`, `worker`, `msw`), or nobody's known. */
export const isBrowsers = (from: string | undefined): boolean =>
  BROWSERS.has(from);
