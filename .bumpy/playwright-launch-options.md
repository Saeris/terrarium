---
"@saeris/terrarium": minor
---

`launchOptions(control)` from `@saeris/terrarium/playwright`: what to launch a Playwright Chromium with to use a sandbox in another process, such as the one the Vite plugin runs in an app's dev server, given its control API. It's the sandbox's proxy for browsers and trust in the certificates the proxy makes, as `terrarium browser` starts a browser: `chromium.launch(await launchOptions("http://127.0.0.1:2580"))`. `route` needs the sandbox in the test's own process, so a test against a dev server's sandbox had to copy `terrarium browser`'s switches. `signIn` already takes an account as the control API's `GET /accounts/:name` gives it, and now says so.
