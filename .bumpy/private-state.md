---
"@saeris/terrarium": patch
---

On Linux and macOS, a sandbox's state directory (`.terrarium`), which holds its accounts' keys and passwords and the private key of the proxy's certificate authority, is now readable only by the user who started the sandbox, and so are the files Terrarium and the reference PDS write there. One an older version left readable by everyone on the machine is closed when it's next opened, so if the directory you gave as `dir` holds other things too, other users can no longer reach those either. `terrarium browser`'s default profile moves to a directory of the user's own in the temporary directory, so it starts afresh there. Nothing changes on Windows.
