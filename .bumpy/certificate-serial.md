---
"@saeris/terrarium": patch
---

A certificate the proxy for browsers makes no longer fails once in 65,536 times with OpenSSL's `illegal padding`: its random serial number could begin with two zero bytes, which isn't a valid integer in a certificate, and the proxy threw as it made the TLS server for that host.
