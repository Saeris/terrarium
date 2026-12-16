---
"@saeris/terrarium": minor
---

`createGroup` now makes an invite-only group with members. Each member asked to join before the group wrote their membership, and an invite-only group refuses that with `JoinClosed`, while a host takes a membership only for someone who asked. The group now invites them, as an admin's app does, and they redeem the invite, as the host asks. The same is there for tests: `invite(group, account)` writes the group's invite in the account's inbox and answers its URI, and `joinGroup(group, account, uri)` redeems it, letting them in whatever the group's join policy.
