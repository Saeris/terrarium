---
"@saeris/terrarium": patch
---

A sandbox given a port that `fetch` and browsers refuse to connect to (the Fetch standard's "bad ports", such as 6000 and 10080) now fails to start, saying which port it is and where it comes from. It used to start, and then nothing could reach it: `terrarium run --port 10080` ended with a bare `fetch failed`. A new PDS, whose port is counted up from the first, passes over those ports too.
