---
"@saeris/terrarium": patch
---

Importing `@saeris/terrarium/playwright` no longer loads Miniflare, node-forge and the group host engine for three of its names: 8 modules and about 28 ms in place of 224 and 466 ms, paid by every test file that imports it. `@saeris/terrarium/msw` and `@saeris/terrarium/register` no longer load Jetstream's firehose decoding to answer a socket (49 modules in place of 76, and 62 in place of 88). The sandbox loads the group host engine, the reference PDS engine and the proxy for browsers only when it first starts one, so importing `@saeris/terrarium` loads 211 modules in place of 263, and no node-forge or `ws` until they're used. Nothing else changes.
