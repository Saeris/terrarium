---
"@saeris/terrarium": minor
---

A sandbox can run several group hosts at once, sharing its PLC directory, PDSes and Jetstream: `groupHost` takes a list, and each host a `name` its addresses are made from, so `{ name: "guilds", worker }` is at `https://guilds.terrarium.test` (`did:web:guilds.terrarium.test`), its groups' handles are under `.guilds.test`, and its console is at `https://guilds.internal`. A host with no name is `groups`, where the one host has always been, so a single `groupHost` is unchanged. Hosts may be commands, Workers, or both. `createGroup` takes the `host` to make a group on, the first when left out, and `joinGroup`, `admit` and `confirmMembership` go to the host that holds the group. `signInAsGroup` approves on the console of the host a group's `endpoint` names. An account can't be called what a group host is, since its PDS would be at the host's address.
