---
"@saeris/terrarium": minor
---

Jetstream takes an account's events only from the host that speaks for it, as Bluesky's relay does, so a reader hears an account or group that moved between hosts from its new host, and not the old host deactivating it afterwards. An account's `#commit` and `#account` events are carried from the host on file for it, or from a host its DID document, read again, names as its PDS, which is then on file; others are rejected, and the event log records each as `rejected`, with the reason. `#identity` is carried from any host, with its handle only from the host on file and only when the DID document names that handle. A `did:web` account, which the sandbox's directory can't resolve, is carried from any host as before. `createJetstream` takes a `resolve` for this and `ingest` the host a frame came from; without them nothing changes. `createPlc`'s directory has `current(did)`, the handle and PDS a DID's document names now.
