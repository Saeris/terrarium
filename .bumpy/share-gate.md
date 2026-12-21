---
"@saeris/terrarium": patch
---

Internally, each outside address of the Vite plugin's door is now reached by a listener of its own behind a gate, never by the dev server's own port, and the gate lets in only a viewer who redeemed an invitation and was admitted; nothing opens such an address yet, so nothing changes for anyone using it. A request for a path that starts with two slashes no longer takes the dev server down when its `Referer` does too.
