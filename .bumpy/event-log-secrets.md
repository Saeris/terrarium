---
"@saeris/terrarium": minor
---

The event log, and `events.jsonl`, keep only what's known to be safe rather than everything that isn't named like a secret. A header's value is kept only when it's on a list of safe ones; a URL's parameters only when their names are, or in an XRPC call unless their names look secret (so `rkey`, once redacted, is kept); the same goes for the URLs in `Referer`, `Location`, `Content-Location` and `Link`, which lose their fragments. A key sent as the whole `Authorization` header is no longer kept as its scheme. A JSON refusal's body keeps its `error`, `message` and `error_description`, with `otherFields` counting the rest, and any other text, what a process prints included, has the tokens and named secrets in it redacted. A file written by an older Terrarium is cleaned when it's next opened. Anything that read another header or field from an event's `detail` finds `[redacted]`, or nothing, in its place.
