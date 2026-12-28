---
"@saeris/terrarium": minor
---

A Workers app configured with Cloudflare's `cf` can be started in a sandbox: `startCfApp`, from the new entry `@saeris/terrarium/cf`, does for a project with a `cloudflare.config.ts` what `startWranglerApp` does for one with a Wrangler file. The project's own `cf` builds it, in the `mode` you name or the one `cf deploy` uses, and it runs under Miniflare with the sandbox as its network, with its Durable Objects, other local bindings, assets and declared secrets, and your `vars` over its own. `cf build` writes to the project's `.cloudflare` directory and nowhere else, so starting an app replaces the build there, and two processes shouldn't start the same project at once. `cf` and `@cloudflare/build-output-utils` are optional peers: a project without them is unaffected.
