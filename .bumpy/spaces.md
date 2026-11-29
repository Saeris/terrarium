---
"@saeris/terrarium": minor
---

Atproto spaces on every account's PDS. Cirrus is now 0.20.1, which carries the 2026-11-24 spaces alpha (the one the reference PDS has published too), and runs with spaces on. Each account has a P-256 `#atproto_kem` key in its DID document, which syncers verify its spaces' data against; an account made by an earlier Terrarium gets one when the sandbox starts, published as an update to its DID document, so it keeps its DID. Cirrus's own conformance suite (`@getcirrus/space-conformance`) passes against an account's PDS, with its syncer inbox and foreign identities mounted in the sandbox as apps.
