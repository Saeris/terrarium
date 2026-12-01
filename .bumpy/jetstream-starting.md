---
"@saeris/terrarium": patch
---

Jetstream's v2 stream no longer sends `OutdatedCursor` for a time up to a minute before the sandbox started, while it has dropped nothing. A client starting with a sandbox often asks for what happened a little before now, which is before a sandbox started moments ago, and was told its cursor was outdated though nothing was missing: Contrail takes that notice as fatal, so every read in a new sandbox's first 20 seconds failed. Bluesky's Jetstream, which keeps far more than a minute, says so only of a time older than everything it keeps. A time from longer before the start still gets the notice, since a sandbox kept on disk had events in an earlier run that a restarted Jetstream doesn't keep.
