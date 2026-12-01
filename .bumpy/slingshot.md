---
"@saeris/terrarium": minor
---

Slingshot's identity lookup, answered from the sandbox's accounts. Indexers such as Contrail learn an account's handle from `com.bad-example.identity.resolveMiniDoc` at `slingshot.microcosm.blue`, and without an answer show the account by its DID. The sandbox now owns that host and answers the method by DID or by handle with the account's DID, handle, PDS and `#atproto` signing key, as Slingshot does, and a 400 `InvalidRequest` for anyone it doesn't have. Slingshot's other methods (`com.atproto.repo.getRecord`, `com.bad-example.repo.getUriRecord`, `com.atproto.identity.resolveHandle`) answer 501, rather than reaching the real Slingshot.
