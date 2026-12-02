---
"@saeris/terrarium": patch
---

`signIn`, and `signInAsGroup` through it, wait for the reference PDS's sign-in page to draw itself before reading it. That page has no form at its load event and draws one afterwards, so a browser slow to draw, as under a full test suite's load, was reported as having "refused the authorization". A real refusal is still reported as soon as the page shows it, and no timeout changed.
