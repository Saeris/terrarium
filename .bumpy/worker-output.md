---
"@saeris/terrarium": patch
---

A Worker's `console` output and `workerd`'s own messages are printed through this process's `console` again, as Miniflare prints them, so a test runner still manages them. Since the event log began recording them they were written straight to the process's streams, which went round the runner: a passing suite printed every Worker's warnings, and a consumer's passing run went from 9 lines of output to 173.
