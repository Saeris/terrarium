---
"@saeris/terrarium": patch
---

A process preloaded with `@saeris/terrarium/register`, or a dev server under the Vite plugin, reaches the sandbox's Jetstream with the `ws` package as well as with the global `WebSocket`. `ws`, which `@atproto/ws-client` uses in Node, and so `@bsky/jetstream` and indexers built on it, opens a socket with an HTTP upgrade request, which the interception forwarded as an ordinary request and answered with a 502 (`Unexpected server response: 502`). An upgrade to one of Bluesky's Jetstream hosts now goes to the sandbox's own Jetstream port, as the global `WebSocket`'s do.
