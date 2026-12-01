---
"@saeris/terrarium": patch
---

A sandbox that answers on its ports (`terrarium start`, the Vite plugin, `startServer`) puts the reference PDS on the next of its PDS ports, from `ports.pds`, as it does each Cirrus account, and a Cirrus account made after it takes the one after. It was on whatever port the system had free, such as 49153, so a sandbox kept to ports someone chose, for a firewall or to keep clear of other work on the machine, had one PDS outside them. A sandbox kept on disk that already has its reference PDS keeps the port it has, which its accounts' `local` addresses name, until it's started afresh. In-process sandboxes (`createTerrarium()` without `listen`) still put it on any free port, as Miniflare does each Cirrus.
