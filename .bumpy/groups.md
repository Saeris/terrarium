---
"@saeris/terrarium": minor
---

Atmosphere Groups: a sandbox can run Bluesky's reference group host, built with the patch in `engines/group-host`, at `https://groups.terrarium.test`, with its console at `https://groups.internal`, where a console page asked for at the host's address is redirected, as apps link to them. Start it with `groupHost: { command, console }`, with `port`, `consolePort` and `proxyPort` to keep it to ports of your own, then `createGroup` makes a group with its founder, join policy, roles and members, and `joinGroup` and `admit` let people in, all over the network as members' apps would. `admit` writes only the group's side of a membership, leaving the member's confirmation to the app under test, and `confirmMembership` writes it as their app would. Groups resolve by handle and DNS, and through the sandbox's Slingshot, their public repos are on Jetstream, their pictures are at the sandbox's `cdn.bsky.app`, and a sandbox started again from its directory keeps them. The Vite plugin makes a project's `groups`, the control API has `/groups`, the CLI has `terrarium groups`, and `signInAsGroup` approves an app's sign-in as a group under Playwright.

The reference PDS's calls for apps through `atproto-proxy` now reach the sandbox. They went out through an undici agent of its own, which its interception never saw, so they failed on DNS.

The proxy for browsers, and the group host's, leave an idle connection they decrypt for its client to close, as the sandbox's own servers already do. They closed one after 6 seconds idle, and when the sandbox's process was busy as that time ran out, a request already waiting in it was lost to a reset.

Jetstream keeps its history in the state directory, `jetstream.jsonl`, so it goes on through a restart for accounts and groups alike, with the times things happened at. It started empty after every restart, so an app reading from before it found nothing. `createJetstream` takes the file to keep it in.

The sandbox's Slingshot also answers `blue.microcosm.identity.resolveMiniDoc`, the alias Slingshot means to keep for `com.bad-example.identity.resolveMiniDoc`, which some clients call first; it answered 501.
