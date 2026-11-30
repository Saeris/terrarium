---
"@saeris/terrarium": patch
---

`terrarium browser` starts a browser signed in to no one. On Windows, Edge signed the new profile in to the Microsoft account Windows was signed in with, by itself, and synced that account's settings, startup pages and site permissions into it, so a browser trusting the proxy's certificates held the person's account and their data, in a temporary folder. Every browser it starts now has `--disable-features=msImplicitSignin`, which stops Edge signing in by itself, and `--disable-sync`, which keeps anything from syncing if someone signs in. A profile an earlier `terrarium browser` made may be signed in already: delete it from `terrarium-browser` in the system's temporary directory. The README says what a browser started some other way on the proxy needs, Edge under Playwright included.
