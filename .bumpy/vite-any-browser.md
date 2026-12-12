---
"@saeris/terrarium": minor
---

A dev server under the Vite plugin is now opened in any browser at its own address, such as `http://localhost:5173`, sign-in included. Signing in sends the browser to the account's server and back to the app, two addresses that exist only inside the sandbox, so the dev server translates both: a redirect to `https://alice.terrarium.test/…` goes out as `http://alice.terrarium.test.localhost:5173/…`, where the dev server answers with the sandbox's own page, and the redirect back to the app's sandbox host comes to the dev server's address. To the sandbox the app is where it was, and a browser on the sandbox's proxy is left alone. The accounts and their passwords are printed with the dev server's addresses.

Server code that runs in a Worker, under `@cloudflare/vite-plugin` or a framework built on it, is pointed at the sandbox as the dev server's own process is: the plugin puts `enter`, from the new `@saeris/terrarium/worker`, first in the Worker's entry, with the config's `unowned`. It carries the Worker's `fetch`, redirects followed as `fetch` follows them, and not its WebSockets.
