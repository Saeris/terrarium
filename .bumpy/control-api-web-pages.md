---
"@saeris/terrarium": minor
---

A web page can't read or drive the control API any more. Any page open on the machine could make accounts, put apps in and pause Jetstream, and one whose own name was made to resolve to the machine (DNS rebinding) could read every account's password. A request from a page of another origin now gets a 403, and so does one that reached the control API by a name other than `localhost` or the sandbox's own `host`: from another machine, use its IP address. A body has to be sent as `application/json`, or it gets a 415, which `curl -d` needs `-H "content-type: application/json"` for. The CLI, the MCP tools, `sandboxAt`, the preload, the Vite plugin and Playwright's `page.request` are answered as they were.
