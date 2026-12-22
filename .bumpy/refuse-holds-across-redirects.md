---
"@saeris/terrarium": patch
---

`unowned: "refuse"` holds where it let a request out. Under Playwright, a `fetch` in the page that the sandbox redirects to an address it doesn't own is refused, as a request straight there is, where it was sent on. In a Worker, a redirect from a server on this machine is held to the same. A host name that only starts like this machine's address, such as `127.example.com`, is no longer taken for this machine, and `[::ffff:127.0.0.1]` now is. Whatever `unowned` says, a redirect that `route` or `enter` follows to another origin, one of the sandbox's own hosts included, no longer carries the request's `Authorization`, `Cookie` and `Proxy-Authorization` there. The README says what `refuse` doesn't cover: it catches a test that reaches the network by mistake, and doesn't contain hostile code.
