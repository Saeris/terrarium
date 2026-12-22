---
"@saeris/terrarium": patch
---

Jetstream's v2 stream refuses a request with an HTTP 400 before the socket opens, as Bluesky's does, with the error by name: `CursorTooOld` for a seq older than what it keeps, `InvalidRequest` for v1's parameter names. A plain `GET` gets the same answer, so a client that asks before it subscribes, as Contrail does, learns that its cursor is too old, where it was told 426 whatever its cursor. On the local port, through the proxy for browsers, in a Worker and for a preloaded process's `ws` package, the socket no longer opens only to close with 1008; under Mock Service Worker, Playwright, `terrarium.connect` and a preloaded process's global `WebSocket`, where it's open before the sandbox hears of it, it still does. A negative cursor is an `InvalidRequest`, and an empty one is none, as on Bluesky's.
