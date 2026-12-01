---
"@saeris/terrarium": minor
---

Atmosphere Groups: a sandbox can run Bluesky's reference group host, built with the patch in `engines/group-host`, at `https://groups.terrarium.test`, with its console at `https://groups.internal`. Start it with `groupHost: { command, console }`, then `createGroup` makes a group with its founder, join policy, roles and members, and `joinGroup` and `admit` let people in, all over the network as members' apps would. Groups resolve by handle and DNS, their public repos are on Jetstream, and a sandbox started again from its directory keeps them. The Vite plugin makes a project's `groups`, the control API has `/groups`, the CLI has `terrarium groups`, and `signInAsGroup` approves an app's sign-in as a group under Playwright.

The reference PDS's calls for apps through `atproto-proxy` now reach the sandbox. They went out through an undici agent of its own, which its interception never saw, so they failed on DNS.
