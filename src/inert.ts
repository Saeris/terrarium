/**
 * Text from outside Terrarium, made safe to print in a GitHub Actions job, whose runner reads the log for commands: `::error::…`, `::add-mask::…`, `::stop-commands::…`. What a service answered or a process said must never be one.
 *
 * As actions/runner reads it (at 55f52e5): a line ends at `\n`, `\r\n` or a lone `\r` (`ProcessInvoker.cs`, 513, a .NET `ReadLine`); one that starts with `::`, once the space before it is trimmed, may be a command (`ActionCommand.cs`, 62–94); and so may one with the older `##[` anywhere in it (132–164).
 */

/** `::` at the start of a line, after any space .NET trims, or characters that don't show, which its comparison of text passes over. */
const LEADING = /^(?<before>(?:(?![\r\n])[\s\p{Cc}\p{Cf}])*)::/gmu;

/**
 * `text` with nothing in it GitHub's runner would take for a command, when that's what reads it: under GitHub Actions only, and for printing only. What breaks a command up is written as JSON escapes it, so what was there still shows, and printed JSON still means what it did.
 */
export const inert = (text: string): string =>
  // No `process` where a helper runs in a Worker, such as Vitest's pool for them.
  typeof process === "object" && process.env["GITHUB_ACTIONS"] === "true"
    ? text
        .replaceAll(/\r(?!\n)/gu, String.raw`\r`)
        .replaceAll("##[", String.raw`##\u005b`)
        .replaceAll(LEADING, String.raw`$<before>\u003a:`)
    : text;
