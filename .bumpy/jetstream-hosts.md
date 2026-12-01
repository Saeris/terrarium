---
"@saeris/terrarium": patch
---

The sandbox's Jetstream answers at `jetstream.us-east.bsky.network` and `jetstream.us-west.bsky.network` too, where `@bsky/jetstream`'s examples and Contrail look for Jetstream v2 unless told otherwise. Only the numbered hosts, `jetstream{1,2}.us-{east,west}.bsky.network`, which are aliases of those two, were the sandbox's, so a client left at its default went to Bluesky's real Jetstream, or was refused.
