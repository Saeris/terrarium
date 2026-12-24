---
"@saeris/terrarium": patch
---

`jetstream.jsonl` is cut back to the 10,000 events it keeps as the sandbox runs, whenever it holds twice that, rather than only when it's next opened, so a long or runaway run no longer grows it without limit.
