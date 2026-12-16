---
"@saeris/terrarium": minor
---

Invites and a group's records from the CLI, the MCP server and the control API, as the library has them. `terrarium groups invite <group> <account>` prints an invite's URI, and `terrarium groups join <group> <account> --invite <uri>` redeems it, whatever the group's join policy; `terrarium groups seed <group> <file>` writes records to the group's public repo. The MCP server's `group_member` takes an `invite` step and an `invite` for `join`, and `seed_group_records` writes a group's records. The control API has `POST /groups/:name/invite` and takes `invite` on `join`.
