---
"@saeris/terrarium": patch
---

Terrarium depends on `@atcute/crypto` 3 and `@atcute/did-plc` 2, atcute's current majors, in place of 2 and 1: nothing Terrarium uses of them changed, and its own types name none of theirs. A project that also depends on atcute's previous majors installs a second copy of each, as of any package whose major moves. Atproto spaces are now also tested with a second client, atcute's `@atcute/space-client`, which reads and syncs a space on either PDS engine as its host and as a member's PDS, and a group host's spaces where one runs; it found nothing that answers otherwise than the library expects.
