---
"@saeris/terrarium": patch
---

`startWranglerApp` now starts a Worker whose bundle imports WebAssembly, text or data, such as an image or PDF library compiled to WebAssembly. Wrangler writes those modules beside the bundle rather than into it, and Miniflare was given the bundle alone, so the Worker failed to start with `No such module "<hash>-<name>.wasm"`. Each module Wrangler writes is now handed to Miniflare as the kind the config's module rules and Wrangler's defaults make it (`.wasm` compiled WebAssembly, `.txt`, `.html` and `.sql` text, `.bin` data, and whatever the config's `rules` add), as `wrangler deploy` uploads it, which also covers the modules `find_additional_modules` keeps apart.
