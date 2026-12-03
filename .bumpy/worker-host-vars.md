---
"@saeris/terrarium": minor
---

A group host that's a Worker takes variables of its own, as `vars` beside its bindings, the way its `wrangler.jsonc` gives them: settings of the host's own, such as who its operators are, and the sandbox's choices for it, such as who may found groups (`GROUP_FOUNDERS`, which Terrarium leaves empty), which they replace. They can't set where the host is or what it reaches (`PUBLIC_URL`, `PLC_URL`, `HANDLE_DOMAIN`, `CONSOLE_URL`), or one of its `secrets`: a Worker given one of those isn't started, rather than answering at an address the sandbox doesn't send anyone to.
