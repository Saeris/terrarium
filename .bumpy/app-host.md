---
"@saeris/terrarium": patch
---

An app put inside the sandbox (`terrarium apps add`, `POST /apps`, or the Vite plugin's `app`) is sent its requests, and its WebSockets, with the `Host` they were addressed to, such as `myapp.internal`, as a reverse proxy sends it. It was sent its own address, `127.0.0.1:<port>`, with the host only in `x-forwarded-host`, and frameworks build a request's URL from `Host`: SvelteKit's dev server took a sign-in posted from `https://myapp.internal` to be a cross-site request, and refused it. The Vite plugin adds its `app` host to `server.allowedHosts`, since Vite refuses a host it doesn't know. A Vite dev server put in some other way needs that host in `server.allowedHosts` too, and says so with a 403 until it has it.
