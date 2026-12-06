---
"@saeris/terrarium": patch
---

A group host that's a Worker takes its own port again, so it can no longer fail to start with "Address already in use". Since a sandbox began starting a group host and its console together, the host's port was picked first and bound later, and something else could take it in between: seen in CI as `Terrarium couldn't start host:groups: Address already in use`. A Worker's host now lets Miniflare bind a port as it picks it, unless `port` names one, and its console is told where the host is once it's there; a command's host and its console still start together. A port the sandbox picks for anything else is no longer handed out twice within a minute, so two things started at once can't be given the same one.
