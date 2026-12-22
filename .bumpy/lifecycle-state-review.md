---
"@saeris/terrarium": minor
---

A sandbox that goes wrong now says so and ends, rather than hanging, carrying on without a word, or losing what it kept. Three of these can stop something that worked, so read them first.

- A group host's command, its `console` and the reference PDS no longer inherit the environment Terrarium runs in, which in CI holds the job's secrets. They're handed what any program needs to run (`PATH`, the home and temporary directories, the locale, the CI runner's markers) and Terrarium's settings. A group host or console that read anything else from it needs it given by name, in the new `groupHost.env`: `env: { DATABASE_URL: process.env.DATABASE_URL }`. `NODE_OPTIONS` isn't passed on to a group host or its console, and `PDS_` variables aren't passed on to the reference PDS.
- A state directory is one sandbox's at a time. A second on the same `dir`, or `terrarium start` where a dev server's sandbox already is, is refused with the pid of the process that has it, where before the last to save won. A lock left by a process that was killed is taken over.
- State that's there and can't be read, a file held by another program or cut short, is an error naming the file, where before some of it was taken for an empty sandbox and written over.

What else is different:

- A group host or console that can't be started, stops, or never answers fails the sandbox's start with what was run, what came of it and the last it printed: at once when it ends, and within 60 seconds otherwise. A Cirrus account or Worker group host that isn't ready in 60 seconds, or a firehose that doesn't open, fails too.
- `dispose()` stops everything even when one part of it won't stop, then rejects with an `AggregateError` naming what didn't. It no longer waits for a reference PDS that's still loading.
- A PDS's firehose that drops is asked for again for about a minute, from the last event it sent, rather than once, so Jetstream misses nothing when a `workerd` restarts. A reference PDS or group host whose process has died is refused by name, with how it ended, and is no longer listed.
- An account a killed sandbox was still making is refused when it's asked for again, saying what to delete, rather than made over the old one's data. One whose PDS didn't start can be asked for again.
- Temporary directories are named for the process they belong to, and those of a process that was killed are removed by the next sandbox. Ones left by earlier versions (`miniflare-*`, `terrarium-reference-*`, `terrarium-groups-*`) aren't touched: nothing says whether they're in use.
- In a sandbox that doesn't listen, the reference PDS takes whichever port is free as it starts, so it no longer fails because another process took one chosen earlier.
- A Jetstream listener that throws is reported on stderr and in the event log, and the others still get every event. An `expect` that fails inside a listener no longer fails the run as an uncaught exception: collect the events and assert outside it.
- `vi.useFakeTimers()` no longer stalls `terrarium.connect`, or has the PLC directory accept a change and not apply it when the date is set back. Put the real timers back before disposing.
- `createGroup` checks that every member exists before it asks the host for anything, and a name asked for on two hosts at once goes to one.
- Accounts with the same password start faster: eight at once took about 1.7 seconds rather than 2.6.
