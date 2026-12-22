---
"@saeris/terrarium": minor
---

The event log no longer marks as failed what the protocol expects to be refused: a DPoP nonce asked for (`use_dpop_nonce`), a token that had run out, a record or handle that isn't there, Jetstream's `CursorTooOld`, and its 426 to a plain `GET`. Each has `expected`, naming the refusal, in place of `failed`, and `~` in its line in place of `!`. `terrarium events --expected`, `events.list({ expected: true })`, `GET /events?expected=1` and the MCP tool `events` list them, and a summary counts each by name, as does a failing Vitest test's evidence. A token refused before it ran out, and everything else answered 400 or more, is still a failure. Anything that read an expected refusal from `failed` has to read `expected` too.
