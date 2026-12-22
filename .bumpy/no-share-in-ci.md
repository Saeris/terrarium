---
"@saeris/terrarium": patch
---

The `share` option no longer shares the dev server where `CI` is set, as it is in a GitHub Actions job: a config that shares for its developer would otherwise open a public address from a job nobody is watching. The log says it was left out, and the plugin's `api.share.start()` still shares it there.
