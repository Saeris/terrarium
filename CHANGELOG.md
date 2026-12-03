# Changelog


















## 0.12.1
<sub>2026-12-03</sub>

- [#47](https://github.com/Saeris/terrarium/pull/47)  *(patch)* Thanks [@Saeris](https://github.com/Saeris)!
  The proxy for browsers ends a connection it decrypts when that connection's TLS fails, as any HTTPS server does, so the browser sends its request again on another. It made each decrypted connection by hand, and such a connection never hears of a TLS error once its handshake is done: the connection stayed open, the HTTP server inside answered once more and then never again, and the browser waited on its next request until it gave up. The error needn't be the connection's own. OpenSSL keeps errors per thread, and when the sandbox is inside a Vite dev server, Mock Service Worker, which carries the app's `fetch` to the sandbox there, makes up a TLS session that `fetch` offers back on its next connection to the same host; OpenSSL can't read it, and the connection that next reads takes the error as its own, often a browser's. In a Vite dev server with a command group host (Bluesky's Rust host) it stopped an app's pages partway through loading in most runs of 0.12.0, with nothing failed in the event log; the group host's own proxy, which is the same proxy, could stall its requests the same way.

## 0.12.0
<sub>2026-12-03</sub>

- [#37](https://github.com/Saeris/terrarium/pull/37)  *(minor)* Thanks [@Saeris](https://github.com/Saeris)!
  The sandbox keeps an event log, always on, for finding out why something went wrong from one place: every request it routes, with the component it came from and the one it went to (a PDS, a group host, the PLC directory, a stand-in, a mounted app, the real network, or refused), its status and timing, how it was authenticated (a JWT's claims, never the JWT), and the error a refusal carried; each PDS, group host and console starting, stopping or crashing, and what it prints; the PLC directory's operations and why it refused any; each host's firehose and what Jetstream did with it; and marks a test drops in. Read it with `terrarium.events.list({ since, until, kinds, component, failed, limit })`, `summary` and `get`, over the control API's `/events`, or with `terrarium events`, one line an event. With a state directory it's kept in `events.jsonl`. `terrarium.fetch` and `outbound` take a `from`, naming who a request came from.
- [#39](https://github.com/Saeris/terrarium/pull/39)  *(minor)* Thanks [@Saeris](https://github.com/Saeris)!
  `terrarium mcp` serves a running sandbox to a coding agent as MCP tools over stdio, a thin client of the control API as the CLI is: the event log's summary, a filtered list and one event in full; the sandbox's status, accounts and groups; and marks, accounts, records, groups and their members, and Jetstream's faults. Read-only tools are annotated as such, answers are the event log's one-line forms with lists that say when there's more, every tool says how to start a sandbox when none is running, and passwords are shown only when asked for. It needs `@modelcontextprotocol/server`, an optional peer dependency.
- [#44](https://github.com/Saeris/terrarium/pull/44)  *(minor)* Thanks [@Saeris](https://github.com/Saeris)!
  Jetstream takes an account's events only from the host that speaks for it, as Bluesky's relay does, so a reader hears an account or group that moved between hosts from its new host, and not the old host deactivating it afterwards. An account's `#commit` and `#account` events are carried from the host on file for it, or from a host its DID document, read again, names as its PDS, which is then on file; others are rejected, and the event log records each as `rejected`, with the reason. `#identity` is carried from any host, with its handle only from the host on file and only when the DID document names that handle. A `did:web` account, which the sandbox's directory can't resolve, is carried from any host as before. `createJetstream` takes a `resolve` for this and `ingest` the host a frame came from; without them nothing changes. `createPlc`'s directory has `current(did)`, the handle and PDS a DID's document names now.
- [#44](https://github.com/Saeris/terrarium/pull/44)  *(minor)* Thanks [@Saeris](https://github.com/Saeris)!
  Terrarium finds a group where its DID document says it is, as the network does, so a group moved to another host is followed there. A group's `endpoint` and `handle`, in `groups()` and `group`, are the PDS and handle its document names now, not the host and handle it was made with; `joinGroup`, `admit` and `confirmMembership` go to the host the document names; Slingshot gives a group's handle from it too. The image CDN fetches blobs for any `did:plc` in the sandbox's directory from the host its document names, so it follows a move and serves groups made on a host directly. A group handle's `_atproto` lookup over DNS-over-HTTPS and a preloaded process's `node:dns` is answered by the host whose handle domain the handle is under, as its `/.well-known/atproto-did` already was, so a group made on a host directly resolves too, and every lookup of a handle under a host's domain is the sandbox's, never the real DNS-over-HTTPS service's. Terrarium's list of groups keeps the name a test gave each and its founder, and state files from earlier versions load as before.
- [#42](https://github.com/Saeris/terrarium/pull/42)  *(minor)* Thanks [@Saeris](https://github.com/Saeris)!
  A failing Vitest test brings its own evidence: call `evidence()` from `@saeris/terrarium/vitest` in a setup file (with a sandbox's control API URL, for one in another process), and each test drops a mark labelled with its full name as it starts, and a test that fails gets the sandbox's failed requests, refusals, crashes and stderr lines since its mark added to its errors, which the default reporter prints beside its assertion and the JSON and JUnit reports keep. A passing test adds nothing, and tests that overlapped against one sandbox are named, since their events can't be told apart. Vitest is an optional peer dependency.
- [#44](https://github.com/Saeris/terrarium/pull/44)  *(minor)* Thanks [@Saeris](https://github.com/Saeris)!
  Both PDS engines run the atproto spaces public beta, which the network has run since 2026-12-01, instead of the 2026-11-24 alpha: Cirrus 0.20.2 (with `@getcirrus/oauth-provider` 0.8.0), and the reference PDS at `@atproto/pds` 0.6.1, both on `@atproto/space` 0.1.0. The beta is wire-compatible with the alpha (space URIs, tokens, MACs, archives and the `com.atproto.space.*` methods are unchanged), so an app's spaces code needs no change. **The optional `@atproto/pds` peer dependency is now `^0.6.1`**, in place of `0.0.0-spaces-alpha-20261124235736`: upgrade it beside Terrarium if you use the reference PDS (`vp add -D @atproto/pds@^0.6.1`), on Node `^24.11.1` or `>=25.1.0`, as it requires. A state directory whose reference PDS was made at the alpha may not open at 0.6.1, since the alpha's account database ran spaces migrations the release doesn't have: start one fresh if it doesn't. Both PDSes' consent pages now make a person tick "I understand" before the broadest grants (a `space:` scope with `authority=*` on Cirrus, `space:*?authority=*` on the reference PDS, and `identity:*` on Cirrus), and `signIn` from `@saeris/terrarium/playwright` ticks it, as it approves whatever the app asks; on Windows, the reference PDS is loaded without the directory fsync it now makes when it creates an account, which Windows refuses.
- [#44](https://github.com/Saeris/terrarium/pull/44)  *(patch)* Thanks [@Saeris](https://github.com/Saeris)!
  A sandbox with a group host's console stops in a tenth of a second rather than five. Terrarium asked every process it started to stop by closing its input and waited five seconds before signalling it, and the reference console, SvelteKit's Node server, never reads its input, so `dispose()` took five seconds every time, and a test's `afterAll` could pass Vitest's ten on a busy machine. The console is now signalled as its input closes. A host that's a command still has its input closed first, which `terrarium-group-host` stops the reference host on in a few tenths of a second, and is signalled after one second rather than five if it hasn't stopped; any process still running a second after its signal is killed, the reference PDS's included. The event log records the console stopping and stopped, with its exit code.
- [#44](https://github.com/Saeris/terrarium/pull/44)  *(patch)* Thanks [@Saeris](https://github.com/Saeris)!
  A Worker's `console` output and `workerd`'s own messages are printed through this process's `console` again, as Miniflare prints them, so a test runner still manages them. Since the event log began recording them they were written straight to the process's streams, which went round the runner: a passing suite printed every Worker's warnings, and a consumer's passing run went from 9 lines of output to 173.

## 0.11.0
<sub>2026-12-03</sub>

- [#35](https://github.com/Saeris/terrarium/pull/35)  *(minor)* Thanks [@Saeris](https://github.com/Saeris)!
  A group host that's a Worker takes variables of its own, as `vars` beside its bindings, the way its `wrangler.jsonc` gives them: settings of the host's own, such as who its operators are, and the sandbox's choices for it, such as who may found groups (`GROUP_FOUNDERS`, which Terrarium leaves empty), which they replace. They can't set where the host is or what it reaches (`PUBLIC_URL`, `PLC_URL`, `HANDLE_DOMAIN`, `CONSOLE_URL`), or one of its `secrets`: a Worker given one of those isn't started, rather than answering at an address the sandbox doesn't send anyone to.
- [#35](https://github.com/Saeris/terrarium/pull/35)  *(patch)* Thanks [@Saeris](https://github.com/Saeris)!
  `admit`, and a group's `members`, work on any group host that follows Atmosphere Groups, not only Bluesky's reference host. `admit` used to try making the membership and change it instead only when the host refused with the reference host's own `JoinRequestNotFound`, so on a host that refuses a record made over one that's there with a generic error, giving roles to a member already in (as everyone is the moment they ask to join an open group) failed, and `createGroup` with an open `joinPolicy` and `members` couldn't make the group. It now asks the host's `listJoinRequests` whether the person is waiting, and approves their request by making the membership if they are, or changes the membership they have if they aren't.

## 0.10.0
<sub>2026-12-03</sub>

- [#32](https://github.com/Saeris/terrarium/pull/32)  *(minor)* Thanks [@Saeris](https://github.com/Saeris)!
  The sandbox's PLC directory takes and refuses operations as `plc.directory` does today, and answers its reads the same way, checked against plc.directory's own rules (`@did-plc/lib` 1.0.0) by sending both the same operations. It now refuses a legacy `create` operation, a field it doesn't know, and an update whose `If-Match` isn't the DID's latest (412), which `@did-plc/lib`'s client sends; and it takes an update that leaves no rotation keys, or repeats one, which a higher-priority key can still undo within 72 hours. Two updates racing on one DID no longer lose one: the second is refused (409). A DID that isn't a well-formed `did:plc` is a 400, a tombstoned one's document is "not available", the document is `application/did+ld+json` with an `ETag` and names the context of each kind of key it holds (an `#atproto_kem` key's too), and refusals give plc.directory's reasons. `/export` pages through every operation, after a time or a `seq`, so the group host's console can find people by handle.

## 0.9.0
<sub>2026-12-03</sub>

- [#30](https://github.com/Saeris/terrarium/pull/30)  *(minor)* Thanks [@Saeris](https://github.com/Saeris)!
  A sandbox can run several group hosts at once, sharing its PLC directory, PDSes and Jetstream: `groupHost` takes a list, and each host a `name` its addresses are made from, so `{ name: "guilds", worker }` is at `https://guilds.terrarium.test` (`did:web:guilds.terrarium.test`), its groups' handles are under `.guilds.test`, and its console is at `https://guilds.internal`. A host with no name is `groups`, where the one host has always been, so a single `groupHost` is unchanged. Hosts may be commands, Workers, or both. `createGroup` takes the `host` to make a group on, the first when left out, and `joinGroup`, `admit` and `confirmMembership` go to the host that holds the group. `signInAsGroup` approves on the console of the host a group's `endpoint` names. An account can't be called what a group host is, since its PDS would be at the host's address.

## 0.8.1
<sub>2026-12-02</sub>

- [#28](https://github.com/Saeris/terrarium/pull/28)  *(patch)* Thanks [@Saeris](https://github.com/Saeris)!
  `signIn`, and `signInAsGroup` through it, wait for the reference PDS's sign-in page to draw itself before reading it. That page has no form at its load event and draws one afterwards, so a browser slow to draw, as under a full test suite's load, was reported as having "refused the authorization". A real refusal is still reported as soon as the page shows it, and no timeout changed.

## 0.8.0
<sub>2026-12-02</sub>

- [#26](https://github.com/Saeris/terrarium/pull/26)  *(minor)* Thanks [@Saeris](https://github.com/Saeris)!
  A group host can be a Cloudflare Worker: `groupHost: { worker: { script, compatibilityDate, durableObjects, r2Buckets, secrets } }` runs its built bundle under Miniflare inside the sandbox, in place of a command, with its Durable Objects, R2 buckets and generated secrets kept in the state directory, the reference host's settings as its variables, and the sandbox as its only network. `createGroup`, `joinGroup`, `admit`, `signInAsGroup` and the rest work against either. `writeAsGroup`, `serviceAuth` and `membersSpace` are exported, for writing as a group in its spaces. The reference PDS says it needs `msw` when it isn't installed, rather than failing in its own process.

## 0.7.0
<sub>2026-12-01</sub>

- [#23](https://github.com/Saeris/terrarium/pull/23)  *(minor)* Thanks [@Saeris](https://github.com/Saeris)!
  `launchOptions(control)` from `@saeris/terrarium/playwright`: what to launch a Playwright Chromium with to use a sandbox in another process, such as the one the Vite plugin runs in an app's dev server, given its control API. It's the sandbox's proxy for browsers and trust in the certificates the proxy makes, as `terrarium browser` starts a browser: `chromium.launch(await launchOptions("http://127.0.0.1:2580"))`. `route` needs the sandbox in the test's own process, so a test against a dev server's sandbox had to copy `terrarium browser`'s switches. `signIn` already takes an account as the control API's `GET /accounts/:name` gives it, and now says so.
- [#24](https://github.com/Saeris/terrarium/pull/24)  *(minor)* Thanks [@Saeris](https://github.com/Saeris)!
  Atmosphere Groups: a sandbox can run Bluesky's reference group host, built with the patch in `engines/group-host`, at `https://groups.terrarium.test`, with its console at `https://groups.internal`, where a console page asked for at the host's address is redirected, as apps link to them. Start it with `groupHost: { command, console }`, with `port`, `consolePort` and `proxyPort` to keep it to ports of your own, then `createGroup` makes a group with its founder, join policy, roles and members, and `joinGroup` and `admit` let people in, all over the network as members' apps would. `admit` writes only the group's side of a membership, leaving the member's confirmation to the app under test, and `confirmMembership` writes it as their app would. Groups resolve by handle and DNS, and through the sandbox's Slingshot, their public repos are on Jetstream, their pictures are at the sandbox's `cdn.bsky.app`, and a sandbox started again from its directory keeps them. The Vite plugin makes a project's `groups`, the control API has `/groups`, the CLI has `terrarium groups`, and `signInAsGroup` approves an app's sign-in as a group under Playwright.

  The reference PDS's calls for apps through `atproto-proxy` now reach the sandbox. They went out through an undici agent of its own, which its interception never saw, so they failed on DNS.

  The proxy for browsers, and the group host's, leave an idle connection they decrypt for its client to close, as the sandbox's own servers already do. They closed one after 6 seconds idle, and when the sandbox's process was busy as that time ran out, a request already waiting in it was lost to a reset.

  Jetstream keeps its history in the state directory, `jetstream.jsonl`, so it goes on through a restart for accounts and groups alike, with the times things happened at. It started empty after every restart, so an app reading from before it found nothing. `createJetstream` takes the file to keep it in.

  The sandbox's Slingshot also answers `blue.microcosm.identity.resolveMiniDoc`, the alias Slingshot means to keep for `com.bad-example.identity.resolveMiniDoc`, which some clients call first; it answered 501.
- [#23](https://github.com/Saeris/terrarium/pull/23)  *(minor)* Thanks [@Saeris](https://github.com/Saeris)!
  Slingshot's identity lookup, answered from the sandbox's accounts. Indexers such as Contrail learn an account's handle from `com.bad-example.identity.resolveMiniDoc` at `slingshot.microcosm.blue`, and without an answer show the account by its DID. The sandbox now owns that host and answers the method by DID or by handle with the account's DID, handle, PDS and `#atproto` signing key, as Slingshot does, and a 400 `InvalidRequest` for anyone it doesn't have. Slingshot's other methods (`com.atproto.repo.getRecord`, `com.bad-example.repo.getUriRecord`, `com.atproto.identity.resolveHandle`) answer 501, rather than reaching the real Slingshot.
- [#23](https://github.com/Saeris/terrarium/pull/23)  *(minor)* Thanks [@Saeris](https://github.com/Saeris)!
  Bluesky's image CDN, answered from the sandbox's PDSes. Apps show avatars, banners and pictures from `cdn.bsky.app/img/<preset>/plain/<did>/<cid>@<format>`, which can't serve a blob only the sandbox has, so every picture was broken. The sandbox now owns `cdn.bsky.app` and answers those addresses with the blob from the PDS of the account with that DID, as it was uploaded: not resized or converted, so it comes in the format it was uploaded in, with that type, whatever preset and format the address names. A picture of anyone the sandbox doesn't have is a 404, rather than one from the network.
- [#23](https://github.com/Saeris/terrarium/pull/23)  *(patch)* Thanks [@Saeris](https://github.com/Saeris)!
  An app put inside the sandbox (`terrarium apps add`, `POST /apps`, or the Vite plugin's `app`) is sent its requests, and its WebSockets, with the `Host` they were addressed to, such as `myapp.internal`, as a reverse proxy sends it. It was sent its own address, `127.0.0.1:<port>`, with the host only in `x-forwarded-host`, and frameworks build a request's URL from `Host`: SvelteKit's dev server took a sign-in posted from `https://myapp.internal` to be a cross-site request, and refused it. The Vite plugin adds its `app` host to `server.allowedHosts`, since Vite refuses a host it doesn't know. A Vite dev server put in some other way needs that host in `server.allowedHosts` too, and says so with a 403 until it has it.
- [#23](https://github.com/Saeris/terrarium/pull/23)  *(patch)* Thanks [@Saeris](https://github.com/Saeris)!
  A process preloaded with `@saeris/terrarium/register`, or a dev server under the Vite plugin, reaches the sandbox's Jetstream with the `ws` package as well as with the global `WebSocket`. `ws`, which `@atproto/ws-client` uses in Node, and so `@bsky/jetstream` and indexers built on it, opens a socket with an HTTP upgrade request, which the interception forwarded as an ordinary request and answered with a 502 (`Unexpected server response: 502`). An upgrade to one of Bluesky's Jetstream hosts now goes to the sandbox's own Jetstream port, as the global `WebSocket`'s do.
- [#23](https://github.com/Saeris/terrarium/pull/23)  *(patch)* Thanks [@Saeris](https://github.com/Saeris)!
  Jetstream's v2 stream no longer sends `OutdatedCursor` for a time up to a minute before the sandbox started, while it has dropped nothing. A client starting with a sandbox often asks for what happened a little before now, which is before a sandbox started moments ago, and was told its cursor was outdated though nothing was missing: Contrail takes that notice as fatal, so every read in a new sandbox's first 20 seconds failed. Bluesky's Jetstream, which keeps far more than a minute, says so only of a time older than everything it keeps. A time from longer before the start still gets the notice, as does one from before the oldest event Jetstream keeps once it has dropped some. With a state directory, the start is the first one, since Jetstream's history goes on through a restart.
- [#23](https://github.com/Saeris/terrarium/pull/23)  *(patch)* Thanks [@Saeris](https://github.com/Saeris)!
  The sandbox's Jetstream answers at `jetstream.us-east.bsky.network` and `jetstream.us-west.bsky.network` too, where `@bsky/jetstream`'s examples and Contrail look for Jetstream v2 unless told otherwise. Only the numbered hosts, `jetstream{1,2}.us-{east,west}.bsky.network`, which are aliases of those two, were the sandbox's, so a client left at its default went to Bluesky's real Jetstream, or was refused.
- [#23](https://github.com/Saeris/terrarium/pull/23)  *(patch)* Thanks [@Saeris](https://github.com/Saeris)!
  A sandbox that answers on its ports (`terrarium start`, the Vite plugin, `startServer`) puts the reference PDS on the next of its PDS ports, from `ports.pds`, as it does each Cirrus account, and a Cirrus account made after it takes the one after. It was on whatever port the system had free, such as 49153, so a sandbox kept to ports someone chose, for a firewall or to keep clear of other work on the machine, had one PDS outside them. A sandbox kept on disk that already has its reference PDS keeps the port it has, which its accounts' `local` addresses name, until it's started afresh. In-process sandboxes (`createTerrarium()` without `listen`) still put it on any free port, as Miniflare does each Cirrus.

## 0.6.2
<sub>2026-11-30</sub>

- [#21](https://github.com/Saeris/terrarium/pull/21)  *(patch)* Thanks [@Saeris](https://github.com/Saeris)!
  No change in behaviour. The source was brought in line with the lint rules of `@saeris/configs` 1.7, which Terrarium is now developed with, alongside Vite+ 1.8 and Yarn 4.19.

## 0.6.1
<sub>2026-11-30</sub>

- [#17](https://github.com/Saeris/terrarium/pull/17)  *(patch)* Thanks [@Saeris](https://github.com/Saeris)!
  `LexiconDocument` takes a lexicon as it comes to hand, with no cast. It asked for `lexicon` as the literal `1` and carried an index signature, so `publishLexicons` and an account's `lexicons` in the Vite plugin refused a lexicon imported from its JSON file or written as a plain object, where `lexicon` is a number, which is how the README's own example has it, and one typed by a library's interface, such as Valicon's `LexiconDoc`. What's published is still checked when it's published: a `lexicon` that isn't 1 is refused then.
- [#18](https://github.com/Saeris/terrarium/pull/18)  *(patch)* Thanks [@Saeris](https://github.com/Saeris)!
  Fixes for stopping a sandbox, found by a program that holds one and opens Edge on its proxy.

  - Closing the sandbox (`server.close()`) no longer waits on the browsers using its proxy. It waited for a browser to close each tunnel it had open through the proxy, and forever on a tunnel whose far end had hung up if the browser sent anything more on it, as Edge does on the connections it keeps open to Microsoft's services, answering the far end's hang-up with a TLS goodbye: a sandbox Edge had sat idle on for a minute or two took from half a minute to over three minutes to close. The proxy now ends every tunnel when it closes.
  - If the reference PDS's process stops under a running sandbox, the process holding the sandbox keeps running, and Terrarium says on stderr that it lost the reference PDS's firehose. Reconnecting to the firehose failed with an unhandled `ECONNREFUSED`, which ended that process, and a Ctrl+C stops the reference PDS's process too, so a program stopping things in its own order on Ctrl+C was ended part way through.
  - The README says what a program holding a sandbox can do on Ctrl+C: not wait for `dispose()` while a Cirrus account is running. Miniflare, which runs each Cirrus, stops its `workerd` and ends the process itself on SIGINT, SIGTERM and SIGHUP, with no option to leave them to the program, so a handler of the program's own gets no further than its first `await`.
- [#19](https://github.com/Saeris/terrarium/pull/19)  *(patch)* Thanks [@Saeris](https://github.com/Saeris)!
  `terrarium browser` starts a browser signed in to no one. On Windows, Edge signed the new profile in to the Microsoft account Windows was signed in with, by itself, and synced that account's settings, startup pages and site permissions into it, so a browser trusting the proxy's certificates held the person's account and their data, in a temporary folder. Every browser it starts now has `--disable-features=msImplicitSignin`, which stops Edge signing in by itself, and `--disable-sync`, which keeps anything from syncing if someone signs in. A profile an earlier `terrarium browser` made may be signed in already: delete it from `terrarium-browser` in the system's temporary directory. The README says what a browser started some other way on the proxy needs, Edge under Playwright included.
- [#19](https://github.com/Saeris/terrarium/pull/19)  *(patch)* Thanks [@Saeris](https://github.com/Saeris)!
  Creating an account on the reference PDS no longer fails now and then with `UpstreamFailure` (`Terrarium couldn't reach the sandbox at http://127.0.0.1:… for https://plc.directory/… (ECONNRESET: read ECONNRESET)`) on a busy machine. The reference PDS, like any process `@saeris/terrarium/register` points at the sandbox, keeps its connection to the sandbox's control API open between requests, and the control API closed a connection once it had been idle for 6 seconds, as a Node server does by default. When the sandbox's process was busy as that time ran out, it closed connections that already had a request waiting in them, which the operating system answers by resetting the connection, and the request, such as the PDS publishing a new account's DID, was lost. The control API, the PLC directory's port and Jetstream's port now leave an idle connection for the client to close.

## 0.6.0
<sub>2026-11-30</sub>

- [#14](https://github.com/Saeris/terrarium/pull/14)  *(minor)* Thanks [@Saeris](https://github.com/Saeris)!
  What an OAuth app built on spaces needs of the sandbox under `vite dev`: its lexicons published as the network finds them, so it can ask for its real scopes on either engine, and its dev server inside the sandbox, hot reloading and all.

  - `terrarium.publishLexicons(name, lexicons)` (or `terrarium lexicons <name> <path>`, `POST /accounts/:name/lexicons`, or an account's `lexicons` in the Vite plugin) writes each lexicon to the account's repo as a `com.atproto.lexicon.schema` record under its NSID, and answers its domain's `_lexicon` TXT lookup with the account's DID: over DNS-over-HTTPS, where Cirrus asks, and through a preloaded process's `node:dns`, where the reference PDS does. The domains an account publishes for are kept with the sandbox's state. A PDS needs a space type's lexicon to show its title on the consent screen and to grant the collections it declares to a scope that names none, and the reference PDS refused any scope naming a type without it (`invalid_scope: Unable to retrieve space declarations`), so an app signing in there had to ask for `space:*`. A domain's lexicons are one account's, as its one `_lexicon` record names one DID.
  - `LexiconDocument` is exported from `@saeris/terrarium`.
  - The Vite plugin's `app` option puts the dev server inside the sandbox at that host, such as `terrarium({ app: "myapp.internal" })`, once it's listening, as `terrarium apps add` would, and takes it out when it closes: every PDS reaches an OAuth client's metadata there, and every browser on the sandbox's proxy reaches the app. It goes in at the address the dev server listens on, so a dev server in middleware mode, which has none, says so rather than starting.
  - A WebSocket a browser on the sandbox's proxy opens to an app (`terrarium apps add`, or the Vite plugin's `app`) is carried through to it. The proxy hung up on every WebSocket but Jetstream's, so Vite's hot reloading, and anything else a dev server's page keeps a socket open for, failed at the app's `.internal` host.
- [#13](https://github.com/Saeris/terrarium/pull/13)  *(patch)* Thanks [@Saeris](https://github.com/Saeris)!
  Fixes found by signing a real OAuth web app in on the reference PDS.

  - Whatever the reference PDS answers arrives as it was sent. It compressed its answer for any client that accepted that, and Terrarium handed the compressed body on as it was: a browser on the sandbox's proxy was shown its sign-in page as raw brotli, and in a process preloaded with `@saeris/terrarium/register` (or a Vite dev server with the plugin) `fetch` failed with `TypeError: terminated` (`Decompression failed`), which an OAuth client reports as `Failed to resolve OAuth server metadata`. Terrarium now asks it for an uncompressed answer, as it does an app it forwards to.
  - `route` gives each request a page makes the fetch metadata a browser sends (`Sec-Fetch-Site`, `-Mode` and `-Dest`), which Chromium adds only once a request is on the network. The reference PDS refused its sign-in page without them, with `invalid_request`, so `route` took an OAuth redirect to a sign-in page only on Cirrus. A `fetch` to the page's own origin is said to be `same-origin`, since Playwright doesn't say which mode it asked for.
  - `signIn(page, account)` signs an account in on the reference PDS's page too: the password and Sign in, then Authorize. It throws with what the page says when the PDS refuses, such as `Wrong identifier or password`.
  - A request forwarded to an app (`terrarium apps add`) arrives with the headers it was made with. It was sent on with Node's `fetch`, which says every request is a `cors` one, so a browser's navigation back to an app's OAuth callback reached it as a cross-site request that isn't a navigation, which Astro's dev server refuses with "Cross-origin request blocked".
  - The reference PDS listens on the sandbox's host, as each Cirrus account does: this machine's loopback unless the sandbox is serving a LAN. It listened on every address this machine has.
  - The README says what the reference PDS does with an OAuth scope that names a space type: it refuses the sign-in with `invalid_scope: Unable to retrieve space declarations` unless it can find that type's lexicon, which nothing in the sandbox publishes.

## 0.5.1
<sub>2026-11-30</sub>

- [#11](https://github.com/Saeris/terrarium/pull/11)  *(patch)* Thanks [@Saeris](https://github.com/Saeris)!
  Fixes found by running a real protocol, Atmail, on both engines.

  - A process preloaded with `@saeris/terrarium/register` (with `terrarium run`, or a Vite dev server with the plugin) has its handles' `_atproto` TXT lookups through `node:dns` (`resolveTxt`) answered by the sandbox, and so does the reference PDS, which runs as one. The reference PDS asks DNS before HTTPS and takes DNS's answer, so every handle it resolved sent a query to the machine's real resolver, and a sandbox account at a real domain that has an `_atproto` record of its own, such as `bsky.app`, resolved to the real account's DID. A `.test` or `.internal` handle nobody holds isn't found, without asking anyone, and with `TERRARIUM_UNOWNED=refuse` every other TXT lookup fails with `EREFUSED` and says so on stderr. The interception holds through `dns.setServers`.
  - The reference PDS now resolves a Cirrus account's handle at `example.com`, `example.org` or `example.net` by that DNS answer: it refuses to fetch anything at those over HTTPS, so it answered `Unable to resolve handle` before. The docs use `example.dev` as the example of a real-domain handle instead, since atproto's own resolvers refuse those domains wherever only HTTPS can answer, as in a test's own process.
  - `EngineName` (`"cirrus" | "reference"`) is exported from `@saeris/terrarium`.
  - `handlers(terrarium)` can be called for sandbox after sandbox in one process, and beside the preload, without Node warning `MaxListenersExceededWarning`: Jetstream's WebSocket handlers are linked once per process, not once per call.
  - The README says that Mock Service Worker's lifecycle events show Terrarium handing each request to an account's PDS, and how to leave those out with `terrarium.internal(url)`, and what an in-memory sandbox still listens on.

## 0.5.0
<sub>2026-11-29</sub>

- [#9](https://github.com/Saeris/terrarium/pull/9)  *(minor)* Thanks [@Saeris](https://github.com/Saeris)!
  The sandbox on a LAN, for a room full of laptops developing against one sandbox.

  - `terrarium start` also runs a proxy for browsers (six above the control API's port: 2586). It answers the sandbox's hosts with certificates from an authority Terrarium makes once and keeps, and tunnels everything else untouched.
  - `terrarium browser [page] --url http://<host>:2580` starts Chrome (or Edge, Brave, Chromium) on that proxy, trusting those certificates, in a profile of its own: PDS sign-in pages and `.internal` apps load in a real browser, on any machine, with nothing installed. The authority's certificate is at the proxy's `/ca.pem` for anyone who'd rather install it.
  - `terrarium apps add myapp.internal http://<laptop>:5173` puts an app running on someone's laptop inside the sandbox, where every PDS reaches it (OAuth client metadata, managing apps, syncer webhooks) and so does every browser on the proxy. Apps are kept with the sandbox's state.
  - A process preloaded with `@saeris/terrarium/register` (or run with `terrarium run`) can use a sandbox on another machine: Jetstream is reached at the sandbox's own address, and `TERRARIUM_UNOWNED=refuse` no longer refuses the sandbox itself. When the sandbox can't be reached for a request, the process gets a 502 XRPC error (`UpstreamFailure`) naming the sandbox, the request and the socket's error, where it used to get a bare "fetch failed".
  - A sandbox started on `0.0.0.0` gives its local addresses (an account's `local`, and the PLC directory and Jetstream in `/health`) at the address the caller reached the control API by, which a laptop can use, instead of `0.0.0.0`.
- [#9](https://github.com/Saeris/terrarium/pull/9)  *(minor)* Thanks [@Saeris](https://github.com/Saeris)!
  Atproto spaces on every account's PDS. Cirrus is now 0.20.1, which carries the 2026-11-24 spaces alpha (the one the reference PDS has published too), and runs with spaces on. Each account has a P-256 `#atproto_kem` key in its DID document, which syncers verify its spaces' data against; an account made by an earlier Terrarium gets one when the sandbox starts, published as an update to its DID document, so it keeps its DID. Cirrus's own conformance suite (`@getcirrus/space-conformance`) passes against an account's PDS, with its syncer inbox and foreign identities mounted in the sandbox as apps.
- [#9](https://github.com/Saeris/terrarium/pull/9)  *(minor)* Thanks [@Saeris](https://github.com/Saeris)!
  The reference PDS as a second engine. `createAccount({ name, engine: "reference" })` (or `terrarium accounts create bob --engine reference`, or `engine` in the Vite plugin's accounts) puts an account on `@atproto/pds` at the 2026-11-24 spaces alpha, an optional peer dependency: the code bsky.social runs, for apps that must behave exactly as they would there, and for testing spaces between two implementations. Its accounts share `https://reference.terrarium.test`, with handles under `.reference.test`. It runs in a process of its own, preloaded to reach the sandbox at the network's addresses and to refuse anything else, in-process sandboxes and `terrarium start` alike. Cirrus's conformance suite passes against it but for one check its alpha answers differently: a `deleteRecord` in a missing space answers 200, not `SpaceNotFound`. On Windows it keeps each account under its DID with underscores for colons, which Windows won't have in a file name. `TERRARIUM_REFERENCE_LOG=<level>` shows its logs.

## 0.4.1
<sub>2026-11-25</sub>

- [#7](https://github.com/Saeris/terrarium/pull/7)  *(patch)* Thanks [@Saeris](https://github.com/Saeris)!
  `route` keeps a page's fragment through a redirect, as a browser does: a navigation to `/devices#device_token=…` that a static host sends on to `/devices/` lands at `/devices/#device_token=…`. It dropped it before, so an app that hands a credential over in a fragment lost it to the first trailing-slash redirect. A redirect that names a fragment of its own still goes there.

## 0.4.0
<sub>2026-11-23</sub>

- [#5](https://github.com/Saeris/terrarium/pull/5)  *(minor)* Thanks [@Saeris](https://github.com/Saeris)!
  `signIn(page, account)` from `@saeris/terrarium/playwright` signs an account in on its PDS's own sign-in and consent page, as a person would, once the app under test has sent the page there: it types the account's password, presses Allow, and resolves when the PDS sends the page back to the app. When the PDS won't let it through (a wrong password, a client it couldn't resolve, permissions it can't show), it throws with what the page says instead of leaving the test to time out. Tested with a real OAuth client (`@atcute/oauth-node-client`) through the whole round trip: PAR, sign-in, consent, the callback, the token exchange, and a DPoP-bound write as the account.
- [#5](https://github.com/Saeris/terrarium/pull/5)  *(minor)* Thanks [@Saeris](https://github.com/Saeris)!
  `terrarium run "<command>"` runs a command, such as an app's dev server or its tests, inside the sandbox in one shell: its Node processes are preloaded with `@saeris/terrarium/register` and given `TERRARIUM_URL`, so they reach the sandbox at the network's own addresses. It uses the sandbox already running at `--url` and leaves it running, or starts one for the command (from `--dir`) and stops it when the command ends. `--unowned refuse` keeps the command off the network. The command's output is its own, Terrarium's one line goes to stderr, and `run` exits as the command did.
- [#5](https://github.com/Saeris/terrarium/pull/5)  *(minor)* Thanks [@Saeris](https://github.com/Saeris)!
  `@saeris/terrarium/vite`: Terrarium as a Vite plugin, where an app says what sandbox it needs in `vite.config.ts`. `vite dev` brings it up with the accounts the plugin names, writes their records (replacing by rkey, every time, so the config stays what's there; a function is given the account, for records that name its DID), and points the dev server's own process at it, so server code reaches it at the network's own addresses. A sandbox already running is used and left running; one the dev server started lasts through restarts and stops when it closes. It stays out of `vite build`, `vite preview` and Vitest. `terrarium start` and `terrarium run` read the same options from the `vite.config.*` they run beside, or `--config`, with their flags winning.
- [#5](https://github.com/Saeris/terrarium/pull/5)  *(minor)* Thanks [@Saeris](https://github.com/Saeris)!
  Jetstream's v2 stream, `/xrpc/network.bsky.jetstream.subscribeEvents`, beside `/subscribe` on every way into the sandbox: Mock Service Worker, Playwright, Miniflare's outbound, the local port and the preload. It frames events as the lexicon does, numbers them with a `seq` to resume from inclusively (or a time in microseconds, clamped with `OutdatedCursor`, or past the tip with `FutureCursor`), filters by `kinds`, `dids` and `collections`, and refuses what Bluesky's refuses (`CursorTooOld`, v1's parameter names, and the rest) by closing the socket with code 1008 and the error as its reason. Compression, `maxMessageSizeBytes` and `#sync` events aren't emulated. A Jetstream listener is now also given each event's seq, and `connect`'s socket has `send`, and passes `onclose` the code and reason.

## 0.3.0
<sub>2026-11-21</sub>

- [#3](https://github.com/Saeris/terrarium/pull/3)  *(minor)* Thanks [@Saeris](https://github.com/Saeris)!
  Jetstream from inside a Worker. With `outbound(terrarium)` as its `outboundService`, a Worker or Durable Object that opens a WebSocket to Bluesky's Jetstream (`fetch(url, { headers: { upgrade: "websocket" } })`) gets the sandbox's, with its `wantedDids`, `wantedCollections` and `cursor`, so an AppView that catches up on a schedule runs under Miniflare unchanged. A socket to anything else Terrarium owns is closed straight away with code 1011 and a reason, rather than left open and silent.

## 0.2.0
<sub>2026-11-20</sub>

-  *(minor)*
  Accounts at real domains. `createAccount({ name, handle: "example.com" })` (or `terrarium accounts create site --handle example.com`) makes an account whose handle lookups, `https://example.com/.well-known/atproto-did` and its `_atproto` DNS-over-HTTPS record, every interceptor answers with the account's DID, so an app that finds its main account by handle finds the sandbox's without being configured to. Nothing else at the domain is touched: the preload in another process asks the sandbox about each handle lookup and sends the ones it doesn't hold on to the network, or refuses them with `TERRARIUM_UNOWNED=refuse`. Handles are checked as domain names and lowercased, and no two accounts can share one.

## 0.1.0
<sub>2026-11-20</sub>

-  *(minor)*
  The first release: an Atmosphere in a box, for developing and testing ATProto apps on your machine without touching the network.

  - A PLC directory that enforces `plc.directory`'s rules, as many accounts as you need, each a real `did:plc` on its own [Cirrus](https://github.com/ascorbic/cirrus) PDS running on `workerd`, and a Jetstream following every PDS's firehose, with switches to pause it or drop an account as a misbehaving relay would.
  - Transparent, as Mock Service Worker is: apps keep their real configuration, and Terrarium answers `plc.directory`, `https://<name>.terrarium.test` PDSes, handle resolution over HTTPS and DNS-over-HTTPS, Bluesky's Jetstream hosts and the parts of Bluesky's AppView apps use to find accounts.
  - Interceptors for every place an app runs: `@saeris/terrarium/msw` in tests, `@saeris/terrarium/playwright` in a browser (OAuth redirects included), `@saeris/terrarium/register` in another Node process such as a dev server, and `@saeris/terrarium/miniflare` and `@saeris/terrarium/wrangler` for Workers.
  - Each interceptor can refuse what Terrarium doesn't own, to prove a test never leaves the sandbox.
  - A `terrarium` CLI and a JSON control API to start a sandbox, make accounts and seed them with records, built for agents as well as people.
