---
"@saeris/terrarium": minor
---

Four helpers for tests, each for something a project's harness had to write by hand:

- `storedSession` from `@saeris/terrarium/atcute` is a client's handler from an OAuth session an app has stored, by `@atcute/oauth-node-client`, `@atcute/oauth-browser-client` or `@atproto/oauth-client-node`: as an account or a group, with DPoP and its nonces done, and never refreshed, so the session stays the app's.
- `sandboxAt(control)`, also from `@saeris/terrarium/atcute`, stands in for a `Terrarium` when the sandbox is in another process: `await sandboxAt(control).account("alice")` is the account with the `handler()` it has in the sandbox's own process, and `sandboxAt(control).handler(alice)` is a client's handler with nobody signed in, without pointing the process at the sandbox.
- `intercept({ control, unowned })` from `@saeris/terrarium/intercept` points the process it's called in at a running sandbox, as preloading `@saeris/terrarium/register` does, until it's let go with `using` or `close()`. Pointing a process at a second sandbox while it's pointed at a first now throws, rather than leaving it at the first unnoticed.
- `globalSetup()` from `@saeris/terrarium/vitest/setup` is a Vitest global setup that starts a project's dev server inside its sandbox, tells the tests where both are with `inject("terrarium")`, and stops both however the run ends.
