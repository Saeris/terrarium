---
"@saeris/terrarium": patch
---

A group host started in WSL fails at once, saying why, when Windows' firewall drops what WSL sends to Windows. The host reaches the sandbox through Terrarium's proxy on Windows' WSL network adapter, and with the firewall in the way it failed later and far from the cause: each lookup it made, such as a DID at the PLC directory, fell through to the network and timed out, so `createGroup` failed with `no key for did:plc:…: error sending request for url (https://plc.directory/…)`. Before it starts the host, Terrarium now asks from the host's own distribution, as its own user, whether the proxy answers, and when nothing does in 3 seconds says so, naming the adapter and a firewall rule that lets WSL in.
