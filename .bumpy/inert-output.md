---
"@saeris/terrarium": patch
---

Under GitHub Actions, nothing Terrarium prints from outside it (a refusal, a process's output, an error that quotes either) can be taken by the runner for a workflow command, such as `::error::` or `##[error]`: what would make it one is printed as an escape. The event log and the API still give it as it was.
