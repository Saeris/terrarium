---
"@saeris/terrarium": minor
---

A group host can be a Cloudflare Worker: `groupHost: { worker: { script, compatibilityDate, durableObjects, r2Buckets, secrets } }` runs its built bundle under Miniflare inside the sandbox, in place of a command, with its Durable Objects, R2 buckets and generated secrets kept in the state directory, the reference host's settings as its variables, and the sandbox as its only network. `createGroup`, `joinGroup`, `admit`, `signInAsGroup` and the rest work against either. `writeAsGroup`, `serviceAuth` and `membersSpace` are exported, for writing as a group in its spaces. The reference PDS says it needs `msw` when it isn't installed, rather than failing in its own process. `signIn` (and so `signInAsGroup`) waits for the reference PDS's page to draw itself before reading it, rather than taking a page still drawing, as on a busy machine, for a refusal.
