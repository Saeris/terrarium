---
"@saeris/terrarium": minor
---

`terrarium mcp` serves a running sandbox to a coding agent as MCP tools over stdio, a thin client of the control API as the CLI is: the event log's summary, a filtered list and one event in full; the sandbox's status, accounts and groups; and marks, accounts, records, groups and their members, and Jetstream's faults. Read-only tools are annotated as such, answers are the event log's one-line forms with lists that say when there's more, every tool says how to start a sandbox when none is running, and passwords are shown only when asked for. It needs `@modelcontextprotocol/server`, an optional peer dependency.
