---
"@saeris/terrarium": patch
---

One malformed request no longer ends the whole sandbox. A `TRACE`, a request line in the form a proxy is sent, a WebSocket or a `CONNECT` to something that isn't an address, and an invalid WebSocket frame each stopped the process, as did a client that went away before it had sent all of a body, and an app in the sandbox that hung up halfway through an answer or answered with a 205 or a status that isn't one. Each is now refused with a 400 or hung up on, and the rest of the sandbox carries on. A path that starts with two slashes also reaches an app as that path, where it was taken for another server's address.
