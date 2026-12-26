---
"@saeris/terrarium": patch
---

A sandbox writes nothing to its state directory's `events.jsonl` or `jetstream.jsonl` once it's disposed. A refusal whose body was still arriving as the sandbox was disposed was written when it came, and if the test had removed the directory by then, as one with a temporary `dir` does, the run failed with an uncaught `ENOENT` though every test had passed. What comes that late is still in `terrarium.events`, in memory only. An event log that can't be written while the sandbox is in use, on a full disk, say, no longer ends the process either: it's said once on stderr, and the events are kept in memory and written when they can be.
