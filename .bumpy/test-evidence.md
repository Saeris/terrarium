---
"@saeris/terrarium": minor
---

A failing Vitest test brings its own evidence: call `evidence()` from `@saeris/terrarium/vitest` in a setup file (with a sandbox's control API URL, for one in another process), and each test drops a mark labelled with its full name as it starts, and a test that fails gets the sandbox's failed requests, refusals, crashes and stderr lines since its mark added to its errors, which the default reporter prints beside its assertion and the JSON and JUnit reports keep. A passing test adds nothing, and tests that overlapped against one sandbox are named, since their events can't be told apart. Vitest is an optional peer dependency.
