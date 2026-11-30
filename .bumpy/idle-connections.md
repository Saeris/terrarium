---
"@saeris/terrarium": patch
---

Creating an account on the reference PDS no longer fails now and then with `UpstreamFailure` (`Terrarium couldn't reach the sandbox at http://127.0.0.1:… for https://plc.directory/… (ECONNRESET: read ECONNRESET)`) on a busy machine. The reference PDS, like any process `@saeris/terrarium/register` points at the sandbox, keeps its connection to the sandbox's control API open between requests, and the control API closed a connection once it had been idle for 6 seconds, as a Node server does by default. When the sandbox's process was busy as that time ran out, it closed connections that already had a request waiting in them, which the operating system answers by resetting the connection, and the request, such as the PDS publishing a new account's DID, was lost. The control API, the PLC directory's port and Jetstream's port now leave an idle connection for the client to close.
