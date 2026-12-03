---
"@saeris/terrarium": patch
---

A sandbox with a group host's console stops in a tenth of a second rather than five. Terrarium asked every process it started to stop by closing its input and waited five seconds before signalling it, and the reference console, SvelteKit's Node server, never reads its input, so `dispose()` took five seconds every time, and a test's `afterAll` could pass Vitest's ten on a busy machine. The console is now signalled as its input closes. A host that's a command still has its input closed first, which `terrarium-group-host` stops the reference host on in a few tenths of a second, and is signalled after one second rather than five if it hasn't stopped; any process still running a second after its signal is killed, the reference PDS's included. The event log records the console stopping and stopped, with its exit code.
