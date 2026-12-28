---
"@saeris/terrarium": minor
---

A Workers app configured with Cloudflare's `cf` can be started in a sandbox: `startCfApp`, from the new entry `@saeris/terrarium/cf`, does for a project with a `cloudflare.config.ts` what `startWranglerApp` does for one with a Wrangler file. The project's own `cf` builds it, in the `mode` you name or the one `cf deploy` uses, and it runs under Miniflare with the sandbox as its network, with its Durable Objects, other local bindings, assets and declared secrets, and your `vars` over its own. `cf build` writes to the project's `.cloudflare` directory and nowhere else, so starting an app replaces the build there; apps started from one project take turns to build, from separate test files too, but a `cf build` or `cf dev` run by hand at the same time doesn't wait. `cf` is an optional peer: a project without it is unaffected.
