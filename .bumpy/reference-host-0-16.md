---
"@saeris/terrarium": patch
---

Bluesky's reference group host is supported at 0.16.0, its current release, in place of 0.14.0. Nothing in your configuration changes, but build the host and its console again, both at 0.16.0: the script in `engines/group-host` takes a checkout at v0.16.0 and refuses any other. Its two patches do what they did, the first now on `atproto-client` 0.15.0. A state directory written by a host at 0.14.0 is taken up by one at 0.16.0, groups and all. If your app signs in as a group with a permission set of its own, give the set a `detail`: the host at 0.16.0 fails to show a member the request of an app whose set has none, though atproto lets a set leave it out, and its console says the request has expired.
