---
"@saeris/terrarium": patch
---

Fixes found by signing a real OAuth web app in on the reference PDS.

- Whatever the reference PDS answers arrives as it was sent. It compressed its answer for any client that accepted that, and Terrarium handed the compressed body on as it was: a browser on the sandbox's proxy was shown its sign-in page as raw brotli, and in a process preloaded with `@saeris/terrarium/register` (or a Vite dev server with the plugin) `fetch` failed with `TypeError: terminated` (`Decompression failed`), which an OAuth client reports as `Failed to resolve OAuth server metadata`. Terrarium now asks it for an uncompressed answer, as it does an app it forwards to.
- `route` gives each request a page makes the fetch metadata a browser sends (`Sec-Fetch-Site`, `-Mode` and `-Dest`), which Chromium adds only once a request is on the network. The reference PDS refused its sign-in page without them, with `invalid_request`, so `route` took an OAuth redirect to a sign-in page only on Cirrus. A `fetch` to the page's own origin is said to be `same-origin`, since Playwright doesn't say which mode it asked for.
- `signIn(page, account)` signs an account in on the reference PDS's page too: the password and Sign in, then Authorize. It throws with what the page says when the PDS refuses, such as `Wrong identifier or password`.
- A request forwarded to an app (`terrarium apps add`) arrives with the headers it was made with. It was sent on with Node's `fetch`, which says every request is a `cors` one, so a browser's navigation back to an app's OAuth callback reached it as a cross-site request that isn't a navigation, which Astro's dev server refuses with "Cross-origin request blocked".
- The reference PDS listens on the sandbox's host, as each Cirrus account does: this machine's loopback unless the sandbox is serving a LAN. It listened on every address this machine has.
- The README says what the reference PDS does with an OAuth scope that names a space type: it refuses the sign-in with `invalid_scope: Unable to retrieve space declarations` unless it can find that type's lexicon, which nothing in the sandbox publishes.
