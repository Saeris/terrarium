---
"@saeris/terrarium": minor
---

A share of the dev server opens the addresses of its accounts' PDSes as it starts, a few seconds after the app's, rather than the first time someone signs in at each, so a sign-in no longer waits minutes for Cloudflare and expires meanwhile. That's for the first four PDSes in the config's order; any other, and a group host's, is opened when it's first needed, as before, and so is one that Cloudflare refuses at the start. The invitation waits for none of them. When an address is slow, the terminal now says what it's waiting on, and says when the network you're on seems to block the checks Terrarium makes, where it used to blame Cloudflare for all of it.
