---
"@saeris/terrarium": patch
---

Fixes found by running a real protocol, Atmail, on both engines.

- A process preloaded with `@saeris/terrarium/register` (with `terrarium run`, or a Vite dev server with the plugin) has its handles' `_atproto` TXT lookups through `node:dns` (`resolveTxt`) answered by the sandbox, and so does the reference PDS, which runs as one. The reference PDS asks DNS before HTTPS and takes DNS's answer, so every handle it resolved sent a query to the machine's real resolver, and a sandbox account at a real domain that has an `_atproto` record of its own, such as `bsky.app`, resolved to the real account's DID. A `.test` or `.internal` handle nobody holds isn't found, without asking anyone, and with `TERRARIUM_UNOWNED=refuse` every other TXT lookup fails with `EREFUSED` and says so on stderr. The interception holds through `dns.setServers`.
- The reference PDS now resolves a Cirrus account's handle at `example.com`, `example.org` or `example.net` by that DNS answer: it refuses to fetch anything at those over HTTPS, so it answered `Unable to resolve handle` before. The docs use `example.dev` as the example of a real-domain handle instead, since atproto's own resolvers refuse those domains wherever only HTTPS can answer, as in a test's own process.
- `EngineName` (`"cirrus" | "reference"`) is exported from `@saeris/terrarium`.
- `handlers(terrarium)` can be called for sandbox after sandbox in one process, and beside the preload, without Node warning `MaxListenersExceededWarning`: Jetstream's WebSocket handlers are linked once per process, not once per call.
- The README says that Mock Service Worker's lifecycle events show Terrarium handing each request to an account's PDS, and how to leave those out with `terrarium.internal(url)`, and what an in-memory sandbox still listens on.
