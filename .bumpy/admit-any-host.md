---
"@saeris/terrarium": patch
---

`admit`, and a group's `members`, work on any group host that follows Atmosphere Groups, not only Bluesky's reference host. `admit` used to try making the membership and change it instead only when the host refused with the reference host's own `JoinRequestNotFound`, so on a host that refuses a record made over one that's there with a generic error, giving roles to a member already in (as everyone is the moment they ask to join an open group) failed, and `createGroup` with an open `joinPolicy` and `members` couldn't make the group. It now asks the host's `listJoinRequests` whether the person is waiting, and approves their request by making the membership if they are, or changes the membership they have if they aren't.
