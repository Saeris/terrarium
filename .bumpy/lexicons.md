---
"@saeris/terrarium": minor
---

Lexicons published in the sandbox, as the network finds them, so an app built on spaces can ask for its real scopes on either engine.

- `terrarium.publishLexicons(name, lexicons)` (or `terrarium lexicons <name> <path>`, `POST /accounts/:name/lexicons`, or an account's `lexicons` in the Vite plugin) writes each lexicon to the account's repo as a `com.atproto.lexicon.schema` record under its NSID, and answers its domain's `_lexicon` TXT lookup with the account's DID: over DNS-over-HTTPS, where Cirrus asks, and through a preloaded process's `node:dns`, where the reference PDS does. The domains an account publishes for are kept with the sandbox's state. A PDS needs a space type's lexicon to show its title on the consent screen and to grant the collections it declares to a scope that names none, and the reference PDS refused any scope naming a type without it (`invalid_scope: Unable to retrieve space declarations`), so an app signing in there had to ask for `space:*`. A domain's lexicons are one account's, as its one `_lexicon` record names one DID.
- `LexiconDocument` is exported from `@saeris/terrarium`.
- The Vite plugin's `app` option puts the dev server inside the sandbox at that host, such as `terrarium({ app: "myapp.internal" })`, once it's listening, as `terrarium apps add` would, and takes it out when it closes: every PDS reaches an OAuth client's metadata there, and every browser on the sandbox's proxy reaches the app. It goes in at the address the dev server listens on, so a dev server in middleware mode, which has none, says so rather than starting.
- A WebSocket a browser on the sandbox's proxy opens to an app (`terrarium apps add`, or the Vite plugin's `app`) is carried through to it. The proxy hung up on every WebSocket but Jetstream's, so Vite's hot reloading, and anything else a dev server's page keeps a socket open for, failed at the app's `.internal` host.
