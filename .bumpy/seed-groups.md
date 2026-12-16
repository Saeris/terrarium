---
"@saeris/terrarium": minor
---

A group's public repo can now be seeded, as an account's is: `seedGroup(group, records)`, `POST /groups/:name/records`, and `records` on a group in the Vite plugin's `groups`, written every time the sandbox starts and given the group when it's a function. What an app publishes as a group, such as a business's menu, is in that repo, which a group token for one of its spaces doesn't reach. The records are written as the founder's app writes them: signed in as the group over the host's OAuth, as atproto's loopback client asking for those collections, the founder approving it with their own service auth, as they would at the host's console. `groupSession(client, person, group, scope)`, exported, is that sign-in, for calling any of the host's methods as the group, and works on any host that serves the reference's `approveAuthorization`.
