---
"@saeris/terrarium": patch
---

Fixes for stopping a sandbox, found by a program that holds one and opens Edge on its proxy.

- Closing the sandbox (`server.close()`) no longer waits on the browsers using its proxy. It waited for a browser to close each tunnel it had open through the proxy, and forever on a tunnel whose far end had hung up if the browser sent anything more on it, as Edge does on the connections it keeps open to Microsoft's services, answering the far end's hang-up with a TLS goodbye: a sandbox Edge had sat idle on for a minute or two took from half a minute to over three minutes to close. The proxy now ends every tunnel when it closes.
- If the reference PDS's process stops under a running sandbox, the process holding the sandbox keeps running, and Terrarium says on stderr that it lost the reference PDS's firehose. Reconnecting to the firehose failed with an unhandled `ECONNREFUSED`, which ended that process, and a Ctrl+C stops the reference PDS's process too, so a program stopping things in its own order on Ctrl+C was ended part way through.
- The README says what a program holding a sandbox can do on Ctrl+C: not wait for `dispose()` while a Cirrus account is running. Miniflare, which runs each Cirrus, stops its `workerd` and ends the process itself on SIGINT, SIGTERM and SIGHUP, with no option to leave them to the program, so a handler of the program's own gets no further than its first `await`.
