/**
 * The time limit for a hook that starts or stops processes: a sandbox's PDSes (each Cirrus account is a Miniflare `workerd`), the CLI an MCP client runs, a browser, a dev server. Vitest's default of ten seconds covers one on an idle machine, but not with two suites running at once, as they may (README, "Contributing").
 *
 * Measured on a 16-thread Windows machine, two full suites at once, over eight rounds: starting a sandbox with Cirrus accounts took up to 17 s (the MCP spec's, which starts the CLI as well), and starting the CLI alone up to 6 s; stopping a sandbox took up to 3 s, and a browser launched on a sandbox's proxy up to 8 s, past 10 s in busier rounds. Sixty seconds is over three times the slowest start and seven times the slowest stop.
 *
 * Hooks that start the reference PDS, a group host or a Wrangler app keep the longer limits they give themselves: the reference PDS's first account alone took up to 80 s on a saturated machine (the README's figures, beside its advice to give a hook that starts a sandbox a timeout of its own).
 */
export const PROCESS_HOOK_MS = 60_000;
