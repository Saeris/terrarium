---
"@saeris/terrarium": minor
---

A behaviour change in `@saeris/terrarium/intercept`: `unowned: "refuse"` wins. If any caller in a process asks for it, what the sandbox doesn't own is refused for the whole process until every caller that asked for it has let go. Before, only the first call's `unowned` counted, so a setup file asking for `refuse` under `terrarium run "vp test"`, whose preload lets everything else out, was ignored without a word and the suite could reach the network. If a suite starts failing with a 502 or `EREFUSED` for a real address, something in its process asks for `refuse` and always meant it to.

A second call now also waits until the interception is in place, fails if it can't be, and keeps it in place after the first caller lets go: it ends with the last. Asking for `refuse` in a process an older version of Terrarium already points at the sandbox throws, since that version can't be made to.
