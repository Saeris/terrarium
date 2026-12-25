---
"@saeris/terrarium": patch
---

Starting a sandbox no longer makes a request to Cloudflare. Miniflare, which runs Cirrus, Worker group hosts and `startWranglerApp`'s apps, fetched `https://workers.cloudflare.com/cf.json` for `request.cf` the first time it started on a machine, and every 30 days after, except under `NODE_ENV=test`, and waited up to three seconds for it. A Worker that reads `request.cf` now gets Miniflare's fixed placeholder everywhere (`colo` is `DFW`, `country` is `US`), as it already did under Vitest, rather than where the machine really is.
