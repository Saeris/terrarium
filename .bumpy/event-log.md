---
"@saeris/terrarium": minor
---

The sandbox keeps an event log, always on, for finding out why something went wrong from one place: every request it routes, with the component it came from and the one it went to (a PDS, a group host, the PLC directory, a stand-in, a mounted app, the real network, or refused), its status and timing, how it was authenticated (a JWT's claims, never the JWT), and the error a refusal carried; each PDS, group host and console starting, stopping or crashing, and what it prints; the PLC directory's operations and why it refused any; each host's firehose and what Jetstream did with it; and marks a test drops in. Read it with `terrarium.events.list({ since, until, kinds, component, failed, limit })`, `summary` and `get`, over the control API's `/events`, or with `terrarium events`, one line an event. With a state directory it's kept in `events.jsonl`. `terrarium.fetch` and `outbound` take a `from`, naming who a request came from.
