---
"@saeris/terrarium": patch
---

Sandboxes started at once in several processes, as Vitest's workers start them, no longer fail now and then with `EADDRINUSE`. A sandbox on free ports (`port: 0`, or in CI) listens on each before it says where it is, rather than find it free and listen later, when another process could have it. A group host that's a command, its console and a new account's PDS are started again on another port, five at most, if something else has the one Terrarium chose. A second account no longer fails when the port after `ports.pds` is taken.

A port you name (`port`, `ports`, `groupHost.port`, `consolePort`, `proxyPort`), or one kept in a state directory, is never moved. If something else has it, the error now says which port it is, which option or file it comes from, and that another sandbox may be running.

A console's port that another program took first is no longer taken for the console because that program answers. A console that never prints the port it listens on, as SvelteKit's Node server does, now takes five seconds longer to start. An account on a reference PDS has the right `local` address after a restart with `ports.pds` at 0.
