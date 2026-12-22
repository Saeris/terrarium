---
"@saeris/terrarium": minor
---

A group has a `local` address, as an account does: where its group host listens on this machine, for a client nothing intercepts, such as a test's own process or `curl`. It's in `groups()` and `group` of a sandbox that runs as a server, in the control API's `/groups` and `/groups/:name`, in `terrarium groups`, and in the MCP tool `groups`, and it follows the group to another host of the sandbox's. A group host listens at `127.0.0.1` alone, so a caller elsewhere on the LAN isn't given it.
