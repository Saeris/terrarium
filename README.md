<div align="center">

# 🏞️ Terrarium

[![npm version][npm_badge]][npm]
[![CI status][ci_badge]][ci]

An Atmosphere in a box: a PLC directory and as many PDSes as you need on your machine, for developing and testing ATProto apps without touching the network.

</div>

---

Every account is a real `did:plc`, registered with a local PLC directory that enforces the same rules as `plc.directory`, on its own [Cirrus](https://github.com/ascorbic/cirrus) PDS running on `workerd`, the runtime Cloudflare runs it on. A Jetstream follows every PDS's firehose. Nothing it does leaves your machine, no DID reaches the public directory, and everything survives a restart.

**It's invisible to the code under test**, as [Mock Service Worker](https://mswjs.io) is. Terrarium answers at the addresses the network uses, and an interceptor hands it the requests:

| Address                                                                                                         | Answered by                                      |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `https://plc.directory`                                                                                         | Terrarium's PLC directory                        |
| `https://<name>.terrarium.test`                                                                                 | that account's PDS, as its DID document names it |
| `https://<handle>/.well-known/atproto-did`, and `_atproto` TXT lookups over DNS-over-HTTPS (Cloudflare, Google) | the account's DID                                |
| `_lexicon` TXT lookups over DNS-over-HTTPS, for a domain whose [lexicons](#atproto-spaces) an account publishes | that account's DID                               |
| `wss://jetstream{,1,2}.us-{east,west}.bsky.network/subscribe`, and [v2](#jetstream)'s path there                | Terrarium's Jetstream                            |
| `https://slingshot.microcosm.blue/xrpc/com.bad-example.identity.resolveMiniDoc`, and its `blue.microcosm` alias | the account's DID, handle, PDS and signing key   |
| `https://cdn.bsky.app/img/<preset>/plain/<did>/<cid>@<format>`                                                  | the blob from the account's PDS, as uploaded     |

So an app keeps its real configuration: atcute's resolvers with their defaults, Bluesky's Jetstream URL, a PDS from a DID document. Any other `.test` host is Terrarium's too, and gets a 502, so nothing aimed at the sandbox can leak.

**A handle can be a real domain.** An app that finds an account by a handle it knows, such as its own main account at `example.dev`, finds the sandbox's account there instead: make one with `{ handle: "example.dev" }` (or `terrarium accounts create site --handle example.dev`), and that handle's `/.well-known/atproto-did` and DNS-over-HTTPS lookups are answered with the account's DID. Nothing else at the domain is touched. The DID is the sandbox's own, since nobody can mint a real account's DID, which is a reason for apps to find accounts by handle rather than by a hard-coded DID.

Not `example.com`, `example.org` or `example.net`, or anything under them: atproto's own resolvers (`@atproto/identity`'s, and the reference PDS's) refuse to fetch anything there, so a handle at one resolves only by a DNS lookup the sandbox answers, which a test's own process [doesn't have](#-not-yet).

## 📦 Installation

```bash
vp add -D @saeris/terrarium
```

## 🔧 Usage

### In tests, with Mock Service Worker

```ts
import { setupServer } from "msw/node";
import { createTerrarium } from "@saeris/terrarium";
import { handlers } from "@saeris/terrarium/msw";

const terrarium = await createTerrarium(); // in memory; pass { dir } to keep it
const alice = await terrarium.createAccount({ name: "alice" });
const server = setupServer(...handlers(terrarium), ...yourOwnHandlers);

server.listen({ onUnhandledFrame: "error" });

// Your code, unchanged: resolves alice's DID at plc.directory, signs in at https://alice.terrarium.test, follows Jetstream.
```

Requests Terrarium doesn't own fall through to your handlers. Its own traffic to its PDS runtimes is let through, but Mock Service Worker sees every connection the process makes, so its lifecycle events show each request to an account's PDS twice: once at the PDS's address, and once at `http://127.0.0.1:<port>`, where Terrarium hands it to the PDS. To count only your app's requests, leave out the ones `terrarium.internal` claims:

```ts
server.events.on("request:start", ({ request }) => {
  if (terrarium.internal(request.url)) {
    return; // Terrarium handing a request to a PDS
  }
  // ...
});
```

A sandbox takes seconds to start, so give the hook that starts it a timeout of its own. Measured on a 16-thread Windows machine: each Cirrus account takes about a second to start (two on a machine whose CPU is saturated); a [group host that's a Worker](#a-group-host-thats-a-worker) adds one to three seconds, since the sandbox also starts the PDS that publishes Atmosphere Groups' lexicons; and the [reference PDS](#the-reference-pds) takes four seconds or more for its first account, nearly all of it Node loading `@atproto/pds`'s 3,800 modules, which took from 12 to 80 seconds on a saturated machine. [Several reference PDSes](#several-reference-pdses) start at once, each a process of its own: two took 3.7 to 5.0 seconds and three 4.6 to 4.9, from nothing and again from a state directory alike, where one took 3.5 to 5.0 and three one after another 12.3 to 13.4. A config's accounts, and a sandbox's PDSes as it starts again from its directory, start together, at most four Cirrus at a time, so the slowest sets the pace: a sandbox with the reference PDS, eight Cirrus accounts, a Worker group host and four groups took 7.6 seconds to make from its config and 5.7 to start again, where one after another took 15.4 and 11.3. `dispose()` takes a few tenths of a second, up to two seconds on a saturated machine, well inside Vitest's ten for a hook.

A sandbox lives until it's disposed. One that a single test uses is let go with `await using`, at the end of its scope however the test ends:

```ts
it("signs alice in", async () => {
  await using terrarium = await createTerrarium();
  const alice = await terrarium.createAccount({ name: "alice" });
  // ...
}); // disposed here, passed or failed
```

One that a file's tests share is made in `beforeAll` and disposed in `afterAll`, since no scope spans the two:

```ts
let terrarium: Terrarium;

beforeAll(async () => {
  terrarium = await createTerrarium();
}, 60_000);

afterAll(async () => {
  await terrarium.dispose();
});
```

Disposing again, or after `await using` has, waits on the first: it's done once. Once disposed, a sandbox refuses whatever it's asked to do, `createAccount`, `fetch`, `connect`, `seed` and the rest, with an error saying it has been disposed, and starts nothing. What only looks something up, `owns`, `internal`, `accounts`, `account`, `groups` and `group`, still answers, as interceptors ask it of every request, so a request to its addresses after it's gone gets that error rather than going to the network; and `events` stays readable. Everything else Terrarium hands out that has a lifetime can be let go the same way: `startServer`'s server, a Jetstream subscription, what `mount` and `route` return, a Wrangler or `cf` app, a Cirrus engine, and an interception.

A test that fakes the clock, with `vi.useFakeTimers()`, can go on using the sandbox: its identities, its PDSes and its Jetstream don't wait on the test's timers. Put the real ones back (`vi.useRealTimers()`) before disposing of it, since Miniflare waits on them to stop.

### In CI

Nothing needs a secret or the network beyond installing dependencies: the sandbox answers at the network's own hostnames itself. With every interceptor [refusing what the sandbox doesn't own](#keeping-everything-off-the-network), a test that reaches the real network fails rather than passing by luck. [Terrarium in CI](./docs/ci.md) is the whole guide, with a workflow to copy: what a sandbox costs on GitHub's runners, how to bound a run, and what to do about pull requests from strangers.

- **Linux**: a current image, such as `ubuntu-latest` (24.04). Cirrus's `workerd` needs glibc 2.27 or newer. The reference PDS's `better-sqlite3` loads a prebuilt binary that needs 2.29 at 12.x, the version `@atproto/pds` asks for, and 2.34 at 13.x, so Ubuntu 20.04 (2.31) can't run 13.x.
- **A browser**, for Playwright: `playwright-core` brings none, so install the Chromium it drives: `npx --no-install playwright-core install --only-shell chromium`. GitHub's hosted images have its system libraries; elsewhere, such as in a container, add `--with-deps`.
- **A group host built from source**, such as the reference host and its console: build it outside the checkout, so the project's test globs and linter don't pick up its files, and cache the build by the host's tag.

[`terrarium run`](#in-another-node-process) and the [Vitest global setup](#testing-against-the-dev-server-with-vitest) behave there as a job needs them to, when `CI` is set, as GitHub sets it:

- **They start a sandbox of their own**, on free ports, and never use one that happens to be running at the usual address. On a machine jobs share, that may be another job's, or something a pull request put there, and it would be given your accounts and trusted with every answer. To use one you started, say so with `TERRARIUM_URL` (or `--url`): the job then fails if no sandbox answers there. A `--port` you give `terrarium run` still holds; the config's ports don't, so read where the sandbox is from `TERRARIUM_URL` in the command (and its local ports from [the variables beside it](#in-a-program-that-isnt-node)), or `inject("terrarium")` in the tests.
- **They can run at once**, each with its own sandbox. Two in one directory need a state directory each (`--dir`), since a sandbox shares its own with nobody.

Set or not, when its `--timeout` runs out `terrarium run` ends the command with [everything the command started](#in-another-node-process), closes its sandbox, and exits with 124. Nothing else bounds a command that never ends. It does the same when a signal asks it to stop, but a job that's cancelled, or a step at its own time limit, signals only the step's own process. So make that `terrarium run`, with `exec`: behind `npm`, `npx` or the step's shell it's never told on Linux and macOS, and the sandbox and the tests are left running until the job is over. Give the step and the job limits of their own too, for whatever comes before:

```yaml
timeout-minutes: 20
steps:
  - run: exec node_modules/.bin/terrarium run "npm test" --unowned refuse --timeout 600000 # ten minutes, in milliseconds
    shell: bash # for exec on Windows too, whose own shell makes every failure's exit code 1
    timeout-minutes: 12
```

The command runs in a shell that hasn't `node_modules/.bin` on its `PATH`, so name a script, as here, or `npx --no-install vitest run`.

A suite that isn't Node's, such as Go's, Python's or a script with `curl`, reaches the sandbox at the same addresses [with `--proxy`](#in-a-program-that-isnt-node):

```yaml
- run: exec node_modules/.bin/terrarium run "go test ./..." --proxy --unowned refuse --timeout 600000
  shell: bash
```

When a run goes red, a failing test's output carries what went wrong in the sandbox during it if [`evidence`](#a-failing-tests-evidence) is in a Vitest setup file. Beyond that, a sandbox keeps nothing on disk without a state directory: given one (`createTerrarium({ dir })`, `--dir`, or the Vite plugin's `dir`; `terrarium start` and `terrarium run` use `.terrarium`), it keeps its last 10,000 events in `events.jsonl` there, one JSON event a line. Upload that file alone when a job fails, since the directory around it holds every account's keys and password, and is readable only by the user who started the sandbox (except on Windows, where who can read it is up to the folder it's in), while [the file has its secrets taken out](#the-event-log), though not the run's URLs, handles and DIDs:

```yaml
- uses: actions/upload-artifact@v7
  if: failure()
  with: { name: terrarium-events, path: .terrarium/events.jsonl }
```

Named by itself like this, the file needs no `include-hidden-files`. A cancelled job isn't a failed one, so this step doesn't run after a cancel.

GitHub's runner reads a job's log for [workflow commands](https://docs.github.com/actions/reference/workflow-commands-for-github-actions), such as `::error::`, and what a service answered can look like one. So under GitHub Actions (`GITHUB_ACTIONS`), what the CLI, a failing test's evidence, the `TERRARIUM_*_LOG` settings and Terrarium's errors quote from outside is printed with any command in it broken up: `##[` as `##\u005b`, `::` at the start of a line as `\u003a:`, and a carriage return by itself as `\r`. The log itself keeps what was said, and so do `formatEvent` and `formatSummary`: a test that prints their lines prints them as they are.

### In a browser, with Playwright

```ts
import { route } from "@saeris/terrarium/playwright";

await route(context, terrarium); // a BrowserContext or a Page
await page.goto("https://your.app/");
```

`route` returns what takes its routes and listeners away again, for a context that outlives the sandbox: `await using` it, or call its `unroute()`. Its pages then go where they were going, and nothing they do lands in the sandbox's log. Playwright can't take a WebSocket route away, so those stay, handing each socket on to where it was going as if they weren't there.

Every request a page makes to Terrarium's addresses is answered by the sandbox, including top-level navigations, so an OAuth redirect lands on the account's PDS sign-in page, on either engine. Jetstream is answered over WebSocket. No TLS or DNS is involved: Playwright hands the request over before it reaches the network. `page.request` and `context.request` aren't a page's requests: Playwright sends them from its own process, where no route reaches, so they go to the network. Use `terrarium.fetch` for a request of the test's own.

Chromium adds a request's fetch metadata (`Sec-Fetch-Site`, `-Mode` and `-Dest`) only once the request is on the network, so `route` adds what the browser would have said, which the reference PDS's sign-in page refuses a request without. Playwright doesn't say which mode a page's `fetch` asked for, so one to the page's own origin is said to be `same-origin`, as the reference PDS's page asks for its own.

Once the app has sent the page to that sign-in page, `signIn` does what a person would there: types the account's password and presses Allow on Cirrus, or Sign in and then Authorize on the reference PDS, and waits for the PDS to send the page back to the app. Where the page makes the person tick "I understand" before a broad grant (every space they're in, `authority=*`, or `identity:*`), it ticks that too, since it approves whatever the app asks: to check that warning, read the page before calling `signIn`.

```ts
import { route, signIn } from "@saeris/terrarium/playwright";

await page.getByLabel("Handle").fill(alice.handle); // your app's own sign-in form
await page.getByRole("button", { name: "Sign in" }).click();
await signIn(page, alice);
```

`route` answers from a sandbox in the test's own process. For one in another, such as the one the [Vite plugin](#in-a-vite-dev-server) runs in an app's dev server or `terrarium start` runs, launch Chromium on the sandbox's proxy instead: `launchOptions` asks its control API for the switches `terrarium browser` starts a browser with, and `signIn` takes an account as `sandboxAt` or `GET /accounts/:name` gives it.

```ts
import { chromium } from "playwright";
import { sandboxAt } from "@saeris/terrarium/atcute";
import { launchOptions, signIn } from "@saeris/terrarium/playwright";

const control = "http://127.0.0.1:2580";
const browser = await chromium.launch(await launchOptions(control));
const alice = await sandboxAt(control).account("alice");
```

Its pages reach the sandbox through the proxy as [`terrarium browser`](#on-a-lan)'s do, apps at `.internal` hosts included, with no TLS or DNS of their own to set up. For Edge, see what it needs [on a LAN](#on-a-lan).

If the PDS won't let the account through, `signIn` throws with what the page says, such as `alice.test's PDS refused the sign-in: Invalid password` (or `Wrong identifier or password`, on the reference PDS), rather than leaving the test to time out. The app's OAuth client must be inside the sandbox, at a `.internal` host, so the PDS can fetch its client metadata: see [On Cloudflare Workers](#on-cloudflare-workers-with-miniflare) for an app on Workers, the [Vite plugin](#in-a-vite-dev-server)'s `app` for a dev server, or `terrarium.mount` for one in the test's own process.

### In tests, with atcute

An account is a client in a line, signed in or not:

```ts
import { Client } from "@atcute/client";

const alice = await terrarium.createAccount({ name: "alice" });

// Signed in with her password.
const rpc = new Client({ handler: await alice.handler() });
// An app signed in as her over OAuth, granted that scope.
const app = new Client({
  handler: await alice.handler({ scope: "atproto repo:com.example.note" })
});
// Nobody signed in, at her PDS.
const anyone = new Client({ handler: terrarium.handler(alice) });
// Nobody signed in, at any address the sandbox answers.
const appview = new Client({
  handler: terrarium.handler("https://public.api.bsky.app")
});

await rpc.post("com.atproto.repo.createRecord", {
  input: { repo: alice.did, collection: "com.example.note", record }
});
```

`alice.handler()` signs her in with her password, as a bot or a script signs in. Given a `scope`, it signs an app in as her over OAuth, asking for that scope. The app is atproto's loopback client, which has no metadata for the PDS to fetch, so nothing has to be put inside the sandbox, and its sign-in is approved without a browser, on either engine. The PDS grants what it would grant an app, and refuses the rest as it would on the network: a write to any other collection gets a 403, `InsufficientScope` on Cirrus and `ScopeMissingError` on the reference PDS. `terrarium.handler` is `terrarium.fetch` at an account's or a group's `endpoint`, or at an address, with nobody signed in.

A session made inline is never signed out, and needn't be: it holds nothing open, and the test process ends once its sandbox is disposed. One held by `await using` is signed out at the end of its scope, once however often it's let go. The reference PDS revokes an OAuth session's tokens then; Cirrus names no revocation endpoint, so a token it gave lasts until it expires, as it does on the network.

```ts
await using app = await alice.handler({
  scope: "atproto repo:com.example.note"
});
```

`handler` is beside an account's data, not part of it: the account is still equal to its data, and serialised and cloned as that alone. The same sessions, as atcute's own `PasswordSession` and `OAuthSession`, come from `@saeris/terrarium/atcute`, for code under test that takes one, or for an account from a sandbox in another process: `alice.handler()` is `passwordSession(terrarium, alice)`, and `alice.handler({ scope })` is `oauthSession(terrarium, alice, { scope })`.

```ts
import { oauthSession, passwordSession } from "@saeris/terrarium/atcute";

await using session = await passwordSession(terrarium, alice);
await using app = await oauthSession(terrarium, alice, {
  scope: "atproto repo:com.example.note"
});
```

`actorResolver(terrarium)` is the sandbox's identity as atcute resolves it, for code that takes a resolver: a handle by its `/.well-known/atproto-did` and DNS over HTTPS, a real domain's included, and a DID from the PLC directory, or from its own host for a `did:web`. `terrarium.fetch` takes what `fetch` takes, so it's handed as it is to anything else that accepts one. Code that reads Jetstream with `@atcute/jetstream` needs nothing more: under the [Mock Service Worker handlers](#in-tests-with-mock-service-worker), `subscribeEvents` at Bluesky's address reads the sandbox's.

Each helper loads its atcute package when it's first called, and they're optional peer dependencies: install `@atcute/password-session` for `passwordSession` and a handler without a scope, and `@atcute/oauth-node-client` and `@atcute/identity-resolver` for `oauthSession`, a handler with a scope, and `actorResolver`. `terrarium.handler` needs none.

A session an app has already, such as one read from its session store after a sign-in in a browser, is a client in a line too, with `storedSession`. It takes what the app's OAuth client stored as it is, whether that's `@atcute/oauth-node-client`, `@atcute/oauth-browser-client` or `@atproto/oauth-client-node`:

```ts
import { storedSession } from "@saeris/terrarium/atcute";

const app = new Client({
  handler: storedSession(terrarium, await sessions.get(alice.did))
});
```

It acts as whoever the session is signed in as, an account or a [group](#atmosphere-groups), at the server its token is for, proving each request with the session's DPoP key and answering the server's demand for a nonce. It needs no atcute package, and none of the app's client keys. The session stays the app's: it's never refreshed, since a refresh token works once and spending it would sign the app out, so a token that has expired or been revoked gets the server's 401.

An app's own OAuth client, such as one whose session store a test reads afterwards, has its sign-in approved the same way, with `approve`:

```ts
import { approve } from "@saeris/terrarium/oauth";

const { url } = await app.authorize({
  target: { type: "account", identifier: alice.did }
});
const { session } = await app.callback(
  (await approve(terrarium, alice, url)).searchParams
);
```

`approve` does over HTTP what `signIn` does in a page: on Cirrus, its consent form with the account's password; on the reference PDS, the API its sign-in page calls. It ticks the "I understand" box Cirrus makes a person tick before a broad grant, such as `space:*?authority=*`, as `signIn` does; the reference PDS's box is its page's alone, and its API grants without it. It resolves to where the PDS sends the browser back: the app's callback with a code, or with the error the PDS sends back instead, as the reference PDS does for a request approved already. When the PDS shows a refusal on its page, such as a wrong password, it throws with what the page says. The reference PDS's API isn't public, so its errors name the step that failed, what the PDS answered and the version of `@atproto/pds` it runs, and `signIn` approves through the page itself. As for `signIn`, the app's client must be inside the sandbox for the PDS to fetch its metadata.

A test whose sandbox is in another process, such as the one the [Vite plugin](#in-a-vite-dev-server) runs in the app's dev server, holds no `terrarium`. `sandboxAt` stands in for it, given the sandbox's control API, in everything above that takes one, and reads the same from there:

```ts
import { sandboxAt } from "@saeris/terrarium/atcute";

const sandbox = sandboxAt("http://127.0.0.1:2580");
const alice = await sandbox.account("alice");

const rpc = new Client({ handler: await alice.handler() });
const app = new Client({
  handler: await alice.handler({ scope: "atproto repo:com.example.note" })
});
const anyone = new Client({ handler: sandbox.handler(alice) });
```

`account` throws when the sandbox has none by that name, and `accounts` gives every one. Only what's asked through it goes to the sandbox, and an address the sandbox doesn't own is refused: the process's own `fetch` is left alone. To point all of the process at the sandbox instead, see [`intercept`](#in-another-node-process).

An account as `GET /accounts/:name` gives it is its data alone, with no `handler`: in a process pointed at the sandbox with [`@saeris/terrarium/register` or `intercept`](#in-another-node-process), `passwordSession({ fetch }, account)` signs it in through that process's own `fetch`. From another process, either way, both sessions work on Cirrus; on the reference PDS a password session does, and an OAuth approval doesn't, since Node's `fetch` sends `Sec-Fetch-Mode: cors` whatever a request asks, and the reference PDS's sign-in page asks for a navigation.

### In another Node process

An app’s dev server, or any script, can use a running sandbox (`terrarium start`) without a line of it changing: preload the interceptor.

```bash
TERRARIUM_URL=http://127.0.0.1:2580 node --import @saeris/terrarium/register server.js
```

That process’s requests to the sandbox’s addresses are forwarded to the sandbox (Mock Service Worker intercepts them in that process), its Jetstream connections are piped to the sandbox’s Jetstream, whether it opens them with the global `WebSocket` or the `ws` package (as `@atproto/ws-client`, and so `@bsky/jetstream`, does in Node), and everything else goes where it always did. So are its handles’ `_atproto` TXT lookups through `node:dns` (`resolveTxt`), for the handles the sandbox holds: resolvers such as `@atproto/identity`’s ask DNS before HTTPS, and would otherwise find a real domain’s own record, and a real account’s DID, first. And so are `_lexicon` lookups of the domains whose lexicons the sandbox publishes. For a dev server started by a tool, pass it through `NODE_OPTIONS="--import @saeris/terrarium/register"`.

A process that can't be preloaded, or shouldn't be for all of its life, such as a test runner's, points itself at the sandbox with `intercept`, which the preload calls too:

```ts
import { intercept } from "@saeris/terrarium/intercept";

await intercept({ control: "http://127.0.0.1:2580", unowned: "refuse" }); // in a Vitest setup file, say

using interception = await intercept({ control }); // or until the end of a scope
```

A second call for the same sandbox shares the first's interception, so a setup file can run for every test file, and the process stays pointed at the sandbox until every caller has let go. `"refuse"` wins: from when any caller asks for it, what the sandbox doesn't own is refused for the whole process, whoever asked first and for what, until every caller that asked for it has let go. So a setup file that asks for it keeps a suite off the network under `terrarium run "vp test"` too, whose preload lets everything else out. A call for another sandbox throws, since a process is pointed at one at a time.

Or let `terrarium run` do both, in one shell:

```bash
terrarium run "yarn dev"                        # or "vp test", or anything else
terrarium run "yarn dev" --unowned refuse       # and keep it off the network
terrarium run "vp test" --timeout 600000        # and end it after ten minutes, with everything it started
```

It uses the sandbox already running at `--url` (`TERRARIUM_URL`, or the `--host` and `--port` it would start on) and leaves it running. With none there, it starts one for the command, from `--dir`, and stops it when the command ends. [In CI](#in-ci) it uses only one that `--url` or `TERRARIUM_URL` names. Whoever started a sandbox stops it: a run started while another's sandbox is up uses that one, and loses it when the other ends (`ECONNREFUSED` in the command, which `terrarium run` explains if it fails), and two started at the same moment both reach for the same ports (`EADDRINUSE`). Give each `--port 0` to have a sandbox of its own, on free ports, and a `--dir`.

The command runs in a shell, so quote it as one argument; its output is its own, and it exits as the command did, or with 128 and the signal's number if a signal ended it. `--timeout` is in milliseconds from when the run starts, its sandbox included, and a run that reaches it exits with 124. Then, or on a Ctrl+C or a signal (130 for SIGINT, 143 for SIGTERM), the command is told to stop, with everything it started, and killed if it hasn't within four seconds. On Linux and macOS it runs in a session of its own for that, so a program in it that opens the terminal itself (`/dev/tty`) can't. On Windows a process can only be told by the console, so a timeout kills at once, and what the command started is found through its parent, so one whose parent has already gone is missed.

To stop a run that has gone on too long, use `--timeout` rather than killing it from outside. Killed outright (SIGKILL, or on Windows any signal another process sends, `taskkill /F` included), it can end nothing: the command is left running, and on Linux and macOS so is each Cirrus account's `workerd`. On Linux and macOS send SIGTERM or SIGINT to the `terrarium` process and it stops everything. On Windows `node_modules/.bin/terrarium` is a script, so the pid of what you started is `cmd.exe`'s and ending that alone stops nothing: end its whole tree, with `taskkill /T /F /PID <pid>`. Only Node processes are preloaded: a Worker under `wrangler dev` runs in `workerd`, which needs [Miniflare's outbound](#on-cloudflare-workers-with-miniflare), and [anything else](#in-a-program-that-isnt-node) needs `--proxy`. So `--unowned refuse` catches a command that reaches the network by mistake, and [doesn't contain hostile code](#keeping-everything-off-the-network).

### In a program that isn't Node

`terrarium run` tells whatever it runs where the sandbox is, so a program in any language can use the sandbox's [local ports](#from-the-command-line) wherever they are:

| Variable                  | Is                                                               |
| ------------------------- | ---------------------------------------------------------------- |
| `TERRARIUM_URL`           | The [control API](#the-control-api)                              |
| `TERRARIUM_PLC_URL`       | The PLC directory                                                |
| `TERRARIUM_JETSTREAM_URL` | Jetstream's `/subscribe`, a `ws:` address                        |
| `TERRARIUM_PROXY_URL`     | The proxy browsers use, which answers at the network's addresses |

With `--proxy`, the program needs none of them: it asks for `https://plc.directory` or `https://alice.terrarium.test`, as it would on the network, and the sandbox answers.

```bash
terrarium run "go test ./..." --proxy
terrarium run "pytest" --proxy --unowned refuse     # and keep it off the network
```

It sets the variables such programs take their proxy from (`HTTPS_PROXY` and its like, in both cases, with `NO_PROXY` for this machine and the sandbox's own host), and those they take the certificates they trust from: `SSL_CERT_FILE` (OpenSSL, Python's `ssl`, Go, `curl`), `CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE`, `NODE_EXTRA_CA_CERTS` and `DENO_CERT`. Most of those replace what a program trusts, so they name a file, removed when the run ends, of every certificate Node and the system trust, any your own such variables named, and the sandbox's. A host the sandbox doesn't own keeps its own certificate, and is reached as before. `TERRARIUM_CA_FILE` is the sandbox's certificate alone, for a program that's given one to add.

Only a program that heeds those variables is reached, which is why it's a flag:

- **Those that trust what the system does, whatever the environment says**, refuse the sandbox's certificate. The `curl` in `C:\Windows\System32` is one: give it `--cacert "%TERRARIUM_CA_FILE%" --ssl-no-revoke`. Git for Windows' `curl` isn't. Go on Windows and macOS is another before Go 1.27.
- **Those that make their own connections**, with a proxy or certificates of their own choosing, are where they always were. aiohttp, for one, reads these only with `trust_env=True`.

`--unowned refuse` has the proxy of the sandbox the run starts refuse what the sandbox doesn't own with a 502, for whatever uses it, a browser included. Hosts your own `NO_PROXY` names aren't left out of the proxy then, since each would be a way past it. It holds for what goes through the proxy alone: a program that ignores the variables still reaches the network. With `--proxy`, a run that uses a sandbox already running fails before its command starts unless that one's proxy refuses too, as one started with `terrarium start --unowned refuse` does.

### In a Vite dev server

Say what sandbox the app needs in `vite.config.ts`:

```ts
import { defineConfig } from "vite";
import { terrarium } from "@saeris/terrarium/vite";
import { menu } from "./fixtures/menu";

export default defineConfig({
  plugins: [
    terrarium({
      accounts: {
        alice: {},
        venue: {
          handle: "venue.example.dev",
          records: (venue) => menu(venue.did) // [{ collection, rkey, record }]
        }
      }
    })
  ]
});
```

`vite dev` then brings the sandbox up with those accounts, and points the dev server's own process at it as `@saeris/terrarium/register` would, so the app's server code (SSR, API routes, server functions) reaches it at the network's own addresses. A sandbox already running (at `TERRARIUM_URL`, or the plugin's `host` and `port`) is used and left running. Otherwise the dev server starts one, keeps it through restarts, and stops it when it closes. The plugin stays out of `vite build`, `vite preview` and Vitest, whose tests make their own sandboxes.

An OAuth client has to be inside the sandbox, at a `.internal` host, for each PDS to fetch its client metadata. Say where with `app`: `terrarium({ app: "myapp.internal", accounts })` puts the dev server there once it's listening, as [`terrarium apps add`](#on-a-lan) would, and takes it out again when it closes, so every PDS and every browser on the sandbox's proxy reach it at `https://myapp.internal`. Its requests arrive addressed to `myapp.internal`, so the plugin adds that host to `server.allowedHosts`. It goes in at the address it listens on, so not in middleware mode, where it has none of its own, and not for a sandbox on another machine, which needs `terrarium apps add` with this machine's LAN address.

An account is made if it's missing; one that's already there keeps its handle and password. Its `records` are written every time the sandbox starts, replacing what's there by rkey, so the config stays what's there: each needs an `rkey`, since one without would be added again every time. A function is given the account, for records that name it, such as an at:// URI with its DID. Its `lexicons` are [published](#atproto-spaces) every time too.

`terrarium start` and `terrarium run` read the same options from the `vite.config.*` in the directory they run in, or the file `--config` names, and their flags win over it. A Vite app needs neither: `terrarium start` is for one sandbox several apps share, and `terrarium run` for commands that aren't a Vite dev server.

Open the dev server where you open any dev server, such as `http://localhost:5173`, in whatever browser you use. Signing in sends a browser to two addresses that exist only inside the sandbox: out to the account's own server, and back to the app. The dev server translates both at its door. A redirect it sends to `https://alice.terrarium.test/…` goes out as `http://alice.terrarium.test.localhost:5173/…`, a name browsers take to be this machine, where the dev server answers with what the sandbox says at that host; and the redirect back to `https://myapp.internal/…` comes to `http://localhost:5173/…`. A page may send the browser to one of them from its own script instead, as an app does when its server hands it the account's authorize URL (`@svelte-atproto/oauth`'s `oauthLogin`), and as the reference PDS's sign-in page does once it's given consent. Each page the dev server passes, its own and a PDS's, gets a small script that has such a navigation go to the translated address instead, let in by its hash where the page has a Content-Security-Policy. It uses the Navigation API, which Chrome and Edge have from 102, Firefox from 147 and Safari from 26.2: in an older browser only redirects are translated, so a sign-in started from a script fails there, as does every sign-in on the reference PDS. To the sandbox the app is still at `myapp.internal`, so its OAuth client is the one it will deploy with. The accounts and their passwords are printed with the dev server's addresses. Chrome, Edge and Firefox take any `.localhost` name to be this machine; a browser that doesn't, or one on another device, needs [the sandbox's proxy](#on-a-lan) instead, as `terrarium browser` opens.

Only where the browser is sent is translated, not what a page's own script fetches: a page that calls a PDS itself reaches the sandbox under Playwright, with `route`, or on the sandbox's proxy. Nor is a form a page posts to a sandbox host, which would lose what it posts if it went elsewhere.

Server code that runs in a Worker, under [`@cloudflare/vite-plugin`](https://developers.cloudflare.com/workers/vite-plugin/) or a framework built on it, makes its requests from `workerd`, where pointing the dev server's process at the sandbox reaches nothing. The plugin points the Worker's own `fetch` at the sandbox too, first thing in the entry that plugin makes for it, with the config's `unowned`. It is `enter` from `@saeris/terrarium/worker`, for a dev server the plugin doesn't know:

```ts
import { enter } from "@saeris/terrarium/worker";

enter({ control: "http://127.0.0.1:2580" }); // before anything that might keep hold of fetch, and never in a deployed Worker
```

It carries `fetch` alone: a WebSocket the Worker opens, Jetstream's included, goes where it was going.

#### Testing against the dev server, with Vitest

Under Vitest the plugin stays out, but tests can have the dev server itself, in its sandbox, from a [global setup](https://vitest.dev/config/globalsetup) file:

```ts
import { globalSetup } from "@saeris/terrarium/vitest/setup";

export default globalSetup();
```

It starts the project's dev server from its Vite config, in a process of its own, waits until it's inside the sandbox, and stops both when the run ends, even if the run is killed. The tests are told where they are:

```ts
import { inject } from "vitest";
import { sandboxAt } from "@saeris/terrarium/atcute";

const { url, control, app } = inject("terrarium"); // http://localhost:5173, http://127.0.0.1:2580, https://myapp.internal

const alice = await sandboxAt(control).account("alice");
const rpc = new Client({ handler: await alice.handler() });
```

| Option   | Does                                                                                                                                               |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config` | Names the Vite config, when it isn't the one Vite finds                                                                                            |
| `root`   | The project's directory, when it isn't the Vitest project's                                                                                        |
| `env`    | Is set in the dev server's environment, which has none of Vitest's own variables                                                                   |
| `fresh`  | Directories in the project to delete first, such as the plugin's `dir` and the app's database, so each run starts from nothing                     |
| `ready`  | Is called with the same addresses before the first test, for what else has to happen by then; if it throws, the run fails and the dev server stops |

With the plugin's `app`, a dev server already in its sandbox there, such as one started by hand to watch the tests in, is used as it is and left running, and neither `fresh` nor `ready` is done; [in CI](#in-ci), only when `TERRARIUM_URL` says which sandbox. If the dev server doesn't come up, or ends while the tests run, or there's no sandbox at a `TERRARIUM_URL` that's set, the run fails and says why, with the last of what the dev server printed. A page of the tests' own opens in Chromium on the sandbox's proxy, with [`launchOptions`](#in-a-browser-with-playwright).

### Sharing the dev server with another device

To show someone what you're working on without deploying it, as a preview link: a teammate on their own laptop, or you on a phone. Ask the Vite plugin to share the dev server, and it opens a [cloudflared quick tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/) to it as it starts and prints an invitation once it has seen its address work. How long that takes is up to Cloudflare: publishing a new tunnel's name took 11 to 21 seconds on some days we tried it, and from 39 seconds to about 16 minutes on another. There's no invitation to give anyone until then. If it's slow, the terminal says once for each thing it's found waiting on: cloudflared connecting, Cloudflare publishing the name, or its edge answering there. Or it says that your network seems to block the checks themselves, as one does that lets only its own server be asked for names, or whose proxy reads https on its way. On a network like that the wait never ends, so try another, or give Node the proxy's certificate in `NODE_EXTRA_CA_CERTS` if you trust it. Sharing is an option of the plugin's:

```ts
terrarium({ app: "myapp.internal", accounts: { alice: {} }, share: true });
```

```text
  ➜  Shared: https://quiet-river-amber.trycloudflare.com/@terrarium/join?invite=… (an invitation, good for anyone you admit, while the share is open: …)
```

Pass the link around as you would a preview's. It opens a page that asks for a name, which they may leave empty, and a button that asks to join: they wait while the terminal asks you about them (the name they typed, which nothing checks, what their browser says it is, and their address as the tunnel reports it), and you press `a` + enter to admit them or `d` + enter to deny them. It asks about one person at a time, and those keys decide on whoever it last asked about, however many are waiting. Once in, they use the app as you do, signing in with the sandbox's accounts. Each PDS they sign in at has a tunnel of its own, and the dev server carries them between those addresses. The PDSes of your config's accounts get theirs as the share starts, a few seconds after the app's, so they're usually there by the time you've let someone in, and the invitation doesn't wait for them. That's for the first four PDSes, in the config's order, where accounts on the same reference PDS have one between them; any other, and a group host and its console, gets one the first time a sign-in goes there. A sign-in that comes before its PDS's address works waits for it: the viewer sees a page that says the address is being set up and goes on by itself once it works, and the terminal tells you they're waiting, and on what. A sign-in itself expires after five minutes, so if it takes longer than that they go back and start it again, with the address there this time. If Cloudflare refuses a PDS its tunnel at the start, the terminal says so, the share goes on without it, and it's asked for again when a sign-in goes there. With the `share` option set, the share's shortcuts sit beside Vite's own (`h` + enter lists them): `s` + enter shares the dev server or stops sharing it, `i` + enter makes another invitation, and `n` + enter takes back every invitation still out, turns away everyone waiting, and makes a new one, for a link that's got to someone it shouldn't have. `share: false` gives you the shortcuts without sharing anything yet. Vite binds them only in a terminal a person is at. The dev server [a Vitest global setup starts](#testing-against-the-dev-server-with-vitest) shares nothing, whatever its config says. Nor does the option share anything where `CI` is set, as it is in a GitHub Actions job, since nobody is there to admit anyone: the log says so, and `api.share.start()` shares it all the same. Code does the same through the plugin's `api.share`, option or not: `start()`, `stop()`, `replaceInvitation()`, and `current`, the open share, whose `invite()`, `invitations()`, `viewers()`, `admit(id)`, `deny(id)` and `revoke(id)` the shortcuts use. Each viewer has a random id that isn't a secret and is never used twice, and who they are: `{ kind: "anonymous" }`, or `{ kind: "named", name }` with the name they typed.

```ts
terrarium({
  share: {
    approval: true, // the default: you admit each person who opens an invitation
    sessionExpiresIn: 8 * 60 * 60 * 1000, // how long someone you admit stays in: the default
    invite: { expiresIn: 60 * 60 * 1000, uses: 5 }, // each invitation: by default, anyone, while the share is open
    cloudflared: "/opt/homebrew/bin/cloudflared" // found on PATH unless given
  }
});
```

Terrarium doesn't download cloudflared: install it first (`brew install cloudflared` on macOS, or from [Cloudflare's downloads](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/)). A quick tunnel needs no Cloudflare account.

**What someone you let in can reach: everything the dev server can.** That's the whole sandbox, every account in it (each one's password is `password`), every other app in it if several share one, and, through Vite, the project's source and whatever else Vite's [`server.fs`](https://vite.dev/config/server-options#server-fs-strict) rules let it serve. To the dev server they look like you, at `localhost`: Terrarium keeps them from the parts of Vite 8 that act on your machine, such as opening a file in your editor, and keeps the sandbox's servers from them too, since a viewer can have a PDS ask, but another plugin's dev-only pages, or a backend behind `server.proxy`, may take them for you too. Invite only people you'd give the source to. While you approve each person, as you do unless you set `approval: false`, an invitation is good for anyone you admit for as long as the share is open, since it gets nobody in by itself; without approval it's good once, for ten minutes, unless you say otherwise. Someone you admit stays in for eight hours, until you stop the share, or until the dev server closes, and stopping the share or revoking them turns away their next request and cuts whatever they have open. Everyone else, someone holding a spent or expired invitation included, gets the same refusal, which says nothing about the project. Someone you deny can't ask again with that link from that browser, but nothing stops them from another. An invitation has twenty waiting at most, and denying a flood of them doesn't free their places until each would have lapsed, ten minutes after it came: if someone keeps at it, replace the link, and give the people you meant it for the new one. Opening an invitation's link doesn't spend it, so a chat app's link preview can't; only its button does.

**What Cloudflare can see: all of it.** Cloudflare's edge ends TLS for a quick tunnel, so Cloudflare can read everything that passes through, sign-ins and the project's source included. Terrarium tells it, and any cache on the way, to keep none of it.

**Limits.** Each quick tunnel has one random hostname, new every time it opens, so every share has new addresses and new invitations. A quick tunnel takes up to 200 requests in flight (more get a `429`), has no uptime guarantee and is meant for testing and development. Any response that streams, such as Server-Sent Events or text sent in parts, is held back until it ends, and one that never ends delivers nothing. WebSockets do pass, at 8 to 17 ms a message when we measured it, but one that nothing is said on is closed after about 125 seconds. Only the app's address takes them, so a PDS's firehose can't be reached at the PDS's. A share opens ten tunnels at most, each a cloudflared process: the app's and up to four for PDSes as it starts, which stay for as long as the share does, and the rest as they're needed, four at most for one person. cloudflared is the only tunnel for now, and it's run without your own cloudflared config or `TUNNEL_*` settings, which are meant for tunnels of yours. A dev server with `server.https` set can't be shared yet. A restart, as an edited config brings, keeps the share and everyone in it only while the `share` option stays exactly as it was; otherwise the share is closed. Accounts the edit added get their PDSes' tunnels then, where there's room among those four. Tunnels never lead to the dev server itself but to a gate in the same process, so when the share or the process ends, there's nothing at the end of one. How the gate works, and what it doesn't protect against, is in [the architecture document](./docs/architecture.md#sharing-a-dev-server).

### On Cloudflare Workers, with Miniflare

A Worker makes its requests from `workerd`, where nothing that patches Node reaches. Give Miniflare Terrarium as its outbound network, and mount the app inside the sandbox when PDSes need to reach it too, as an OAuth sign-in does:

```ts
import { mount, outbound } from "@saeris/terrarium/miniflare";

const app = new Miniflare({
  ...workerOptions,
  outboundService: outbound(terrarium)
});

mount(terrarium, "app.example.test", app); // https://app.example.test, for PDSes and Playwright pages alike
```

`outbound` sends what Terrarium doesn’t own to the real network, or refuses it with `{ unowned: "refuse" }`. A Worker or Durable Object that opens a WebSocket to Jetstream gets the sandbox’s, cursor and filters included.

Or let Terrarium do all of that from the app’s Wrangler config: bundled as `wrangler deploy` bundles it, with its bindings, Durable Objects, assets and `.dev.vars` as `wrangler dev` reads them.

```ts
import { startWranglerApp } from "@saeris/terrarium/wrangler";

const app = await startWranglerApp(terrarium, {
  config: "apps/web/wrangler.jsonc",
  host: "app.example.internal", // .internal for an OAuth client: atproto’s OAuth libraries refuse .test
  vars: { PUBLIC_ORIGIN: "https://app.example.internal" }
});

await page.goto(app.url); // with route(context, terrarium)
```

For an app configured with Cloudflare’s `cf`, the same from its `cloudflare.config.ts`: built by the project’s own `cf build`, as `cf deploy` builds it, with its bindings, Durable Objects and assets.

```ts
import { startCfApp } from "@saeris/terrarium/cf";

const app = await startCfApp(terrarium, {
  project: "apps/web", // the directory its cloudflare.config.ts is in
  host: "app.example.internal",
  vars: { PUBLIC_ORIGIN: "https://app.example.internal" },
  mode: "test" // as `cf build --mode` takes it: left out, the one `cf deploy` builds in
});
```

The secrets it declares (`bindings.secret()`) come from its `.dev.vars` or `.env` files, that mode’s first. Unlike under `cf dev` with Wrangler, whatever else is in those files is ignored: put it in `vars`, which needn’t be declared. `cf build` always writes to the project’s `.cloudflare` directory, so starting an app replaces the build there. Apps started from one project take turns to build, even from separate processes, such as test files Vitest runs side by side, and each keeps its own. A `cf build` or `cf dev` you run by hand doesn’t wait its turn: don’t run one in the project meanwhile.

### Keeping everything off the network

By default, as with Mock Service Worker, what Terrarium doesn't own goes where it always did. To catch a test that reaches for the network, have every interceptor refuse the rest. A refused request gets a 502, a refused WebSocket fails, a preloaded process's refused `node:dns` TXT lookup fails with `EREFUSED`, and each refusal is printed on stderr with where it was going, because the app under test may swallow the failure. Requests to this machine (`localhost`, `127.0.0.1`), where the app under test and the sandbox's control API run, still go through, except from a Worker given `outbound` or started by `startWranglerApp` or `startCfApp`, where those are refused too.

| Where                | How                                                              |
| -------------------- | ---------------------------------------------------------------- |
| Mock Service Worker  | `server.listen({ onUnhandledFrame: "error" })`                   |
| Playwright           | `route(context, terrarium, { unowned: "refuse" })`               |
| Another Node process | `TERRARIUM_UNOWNED=refuse` beside `TERRARIUM_URL`                |
| `intercept`          | `intercept({ control, unowned: "refuse" })`                      |
| Miniflare            | `outbound(terrarium, { unowned: "refuse" })`                     |
| Wrangler             | `startWranglerApp(terrarium, { ...options, unowned: "refuse" })` |
| `cf`                 | `startCfApp(terrarium, { ...options, unowned: "refuse" })`       |
| A program not Node's | `terrarium run "<command>" --proxy --unowned refuse`             |
| The sandbox's proxy  | `terrarium start --unowned refuse`                               |

That catches a test that reaches the network by mistake. It doesn't contain hostile code: it doesn't cover a client that goes around the global `fetch` (the `undici` package's own `request` and `fetch`, a raw socket), a program that isn't Node, anything listening on another port of this machine, or, under Playwright, an address a server on this machine redirects the page to, which the browser follows by itself. To run code you don't trust, such as a stranger's pull request, limit what the machine it runs on can reach.

Your app's own services are yours to answer, as with Mock Service Worker: a Playwright route or a handler of your own, registered after Terrarium's.

### From the command line

Start a sandbox, and leave it running:

```bash
terrarium start                       # keeps its state in ./.terrarium
```

At a terminal it prints a summary. Run from a script or by an agent, it prints one line of JSON once it's ready, with the control API's, the PLC directory's and Jetstream's URLs and every account. A coding agent can also use the running sandbox through [MCP tools](#for-coding-agents-over-mcp).

Then, from another shell, make accounts as you need them and fill them with records. Every command prints JSON, and `terrarium --help` (or `--help` after any command) says what it takes.

```bash
terrarium accounts create alice       # alice.test, password "password"
terrarium accounts create bob --handle bob.example.test --password hunter2
terrarium accounts create eve --pds east   # on a reference PDS of its own, eve.east.test
terrarium seed alice fixtures.json    # or pipe them in: terrarium seed alice -
terrarium lexicons alice ./lexicons   # publish lexicons from alice: a file, or every .json under a directory
terrarium accounts                    # DIDs, handles, PDS URLs and passwords
terrarium groups create club --founder alice --policy open   # with a group host: club.groups.test
terrarium groups join club bob        # bob asks to join, as his app would
terrarium groups admit club bob --roles poster   # and alice lets him in, or changes his roles
terrarium groups confirm club bob     # bob's own side of it, as his app writes it once he's in
terrarium groups invite club carol    # alice invites carol: prints the invite's URI
terrarium groups join club carol --invite <uri>   # carol redeems it, whatever the group's join policy
terrarium groups seed club menu.json  # the group's public repo, as alice's app writes it as the group
```

An account comes back as:

```json
{
  "name": "alice",
  "did": "did:plc:utpe647yoe7vjt5uihb5kpuj",
  "handle": "alice.test",
  "endpoint": "https://alice.terrarium.test",
  "local": "http://127.0.0.1:2600",
  "password": "password"
}
```

A running sandbox also answers on local ports, for clients nothing intercepts, such as `curl`: each PDS at its `local` address, a group's host at the group's (on the sandbox's own machine alone), the PLC directory at `http://127.0.0.1:2582` and Jetstream at `ws://127.0.0.1:2584/subscribe`, or wherever `TERRARIUM_PLC_URL` and `TERRARIUM_JETSTREAM_URL` say in a command [`terrarium run`](#in-a-program-that-isnt-node) runs. Signing in with the password works (`com.atproto.server.createSession`).

### Jetstream

The same events and query parameters as Bluesky's Jetstream (`wantedDids`, `wantedCollections` with `.*` prefixes, and a microsecond `cursor` to replay from), fed straight from every PDS's firehose. It keeps the last 10,000 events for replaying, with the times they happened at. With a state directory it keeps them there too, in `jetstream.jsonl` (which never holds more than twice that many), so its history goes on through a restart, as Bluesky's does through its own: an app resuming from its cursor, or reading from a while back, still gets what accounts and groups did before. In memory, its history starts empty. As on the network, an app that first reads from a moment after something happened, such as the groups a project's config makes as its dev server starts, doesn't get it from Jetstream.

Its v2 stream, which `@bsky/jetstream` reads, is at `/xrpc/network.bsky.jetstream.subscribeEvents` on the same hosts:

- Frames are the lexicon's `{ $type: "message", payload }`.
- Every event carries a `seq` to resume from, inclusively. A `cursor` of 10¹⁵ or more is a time in microseconds instead, and one older than what's kept is clamped, with an `OutdatedCursor` notice first. A time up to a minute before the sandbox started (with a state directory, first started there) gets no notice while nothing has been dropped, since a client starting with the sandbox often asks for what happened a little before now, and Bluesky's, which keeps far longer, would say nothing of it.
- The filters are `kinds`, `dids` and `collections`, and `collections` narrows only commits.
- What it refuses gets an HTTP 400 before the socket opens, as on Bluesky's, with the error by name: `{ "error": "CursorTooOld", … }` for a seq older than what's kept, or `InvalidRequest` for v1's parameter names. A plain `GET` is answered the same way, or with a 426 when the socket would open, so a client can ask before it subscribes. Where the socket has already opened by the time the sandbox hears of it (under Mock Service Worker, which is also how a preloaded process's global `WebSocket` is carried, Playwright, and `terrarium.connect`), it's closed at once instead, with code 1008 and `CursorTooOld: …` as the reason.
- A client sending anything ends the stream, as it does on Bluesky's.

Not emulated: compression (`zstdDictionary` is refused), `maxMessageSizeBytes`, and `#sync` events.

In the test's own process, `terrarium.jetstream.subscribe(filter, listener)` returns how to stop, which the end of a `using` scope calls too. Disposing of the sandbox ends every subscriber, and closes every socket to Jetstream with 1001 (`Jetstream has stopped.`), as a server going away does.

There's no relay between the hosts and Jetstream, but Jetstream takes an account's events only from the host that speaks for it, as Bluesky's relay does: the host its DID document names as its PDS. So when an account or group moves to another host, its events come from the new host once the directory names it, and the old host's, such as its deactivating the account it no longer holds, are rejected. Any host's `#identity` is carried, with its handle only from that host. The [event log](#the-event-log) says why a frame was rejected.

It can also misbehave on purpose, as a real relay does, so you can test what your app does about it:

```bash
terrarium jetstream pause             # hold every event back, as a relay that has fallen behind
terrarium jetstream resume            # deliver what was held back
terrarium jetstream ignore alice      # never carry alice's events, as a relay that drops her PDS
terrarium jetstream heed alice        # carry them again (what was missed stays missed)
terrarium jetstream                   # what's switched on
```

### Atproto spaces

Every account's PDS hosts [spaces](https://atproto.com), permissioned data, at the public beta the network runs since 2026-12-01: Cirrus 0.20.2 and [the reference PDS](#the-reference-pds) 0.6, both on `@atproto/space` 0.1.0. Each account's DID document names its `#atproto_kem` key, which syncers verify its spaces' data against. Cirrus's own conformance suite, [`@getcirrus/space-conformance`](https://www.npmjs.com/package/@getcirrus/space-conformance), passes against an account on either, every check but one that waits out a real registration's lifetime, and one where the reference PDS answers differently. And the two work together: a member on one writes to a space hosted on the other, the host learns of it, and an app syncing the space reads the write from the member's PDS with the host's credential.

What the protocol calls back has to be reachable from the space's host: a syncer's webhook (`authorizeSpaceSync`), a managed space's managing app (`checkAccess`, named as `did:web:<host>#<service>`), an OAuth client's metadata. Put the app inside the sandbox at a `.internal` host, with `terrarium.mount` in the same process, the [Miniflare](#on-cloudflare-workers-with-miniflare) adapters for a Worker, or [`terrarium apps add`](#on-a-lan) for a dev server anywhere on the network, and serve its did:web document there.

Space methods refuse app-password sessions, as the reference PDS does: sign in with the account's password (`com.atproto.server.createSession`) or through OAuth. An OAuth client asks for the spaces it works with by type, such as `space:com.example.room?manage=create` to make rooms, and Cirrus refuses a space of any other type with `InsufficientScope`.

A PDS looks a space type up in the lexicon its domain publishes: for the title its consent screen shows, and, for a scope that names no collections, as that one doesn't, for the collections the type declares, which are what the grant lets the app write. The reference PDS refuses the sign-in when it can't find the lexicon, with `invalid_scope: Unable to retrieve space declarations`, whether or not the scope lists collections, and Cirrus, without it, grants a scope that names no collections nothing to write. So publish your space types' lexicons in the sandbox, as you would on the network, from the account that holds your domain's:

```ts
// lexicons/com/example/room.json
const room = {
  lexicon: 1,
  id: "com.example.room",
  defs: {
    main: {
      type: "space",
      key: "any",
      title: "Rooms",
      collections: ["com.example.note"]
    }
  }
};

await terrarium.publishLexicons("rooms", [room]);
```

```bash
terrarium lexicons rooms ./lexicons     # every .json under it
```

Or with the [Vite plugin](#in-a-vite-dev-server), as an account's `lexicons`: `accounts: { rooms: { lexicons: [room] } }`. Each is a `com.atproto.lexicon.schema` record in the account's repo, under its NSID, and the sandbox answers the domain's `_lexicon` TXT lookup with the account's DID: over DNS-over-HTTPS, where Cirrus asks, and through a preloaded process's `node:dns`, where the reference PDS does. A domain's lexicons are one account's: `com.example.room` and `com.example.note` are both `example.com`'s, and `com.example.chat.message` is `chat.example.com`'s. Publish them before an app first asks for them, since the reference PDS remembers for five minutes that it couldn't find one.

### The reference PDS

An account can be on the reference PDS instead, `@atproto/pds`, the code bsky.social runs: for an app that must behave exactly as it would there, and for testing spaces between two implementations. It's an optional peer dependency, `^0.6.1`, at the same spaces beta as Cirrus's, and needs Node `^24.11.1` or `>=25.1.0`:

```bash
vp add -D @atproto/pds@^0.6.1 msw
terrarium accounts create bob --engine reference        # or createAccount({ name: "bob", engine: "reference" })
```

It needs `msw` too, another optional peer: its process is preloaded with `@saeris/terrarium/register`, which intercepts its requests with Mock Service Worker.

Its native `better-sqlite3` has to be built at install: allow it in your package manager if it holds install scripts back (Yarn's `dependenciesMeta`, pnpm's `onlyBuiltDependencies`).

The reference PDS is multi-user, so its accounts share one host, `https://reference.terrarium.test`, and their handles are under `.reference.test` (`bob.reference.test`), as bsky.social's are under `.bsky.social`: it vouches for those itself, and looks every other handle up as anyone would. It runs on Node in a process of its own, preloaded as [`terrarium run`](#in-another-node-process) preloads a dev server and refusing anything outside the sandbox, so it reaches the sandbox's PLC directory, Cirrus accounts and apps at the network's addresses. Its own port is on the sandbox's host, as each Cirrus account's is: this machine's loopback unless the sandbox is serving a LAN. It's the next of the PDS ports (from `ports.pds`) when its first account is made, and kept after that. Its data is kept in the state directory's `reference` folder; set `TERRARIUM_REFERENCE_LOG=info` (or another level) to see its logs.

If its process dies, the sandbox doesn't start it again: whatever needs it next is refused with how it ended and the last of what it printed, and it's no longer among `referencePdses()`. A Cirrus account's `workerd` that dies is started again by Miniflare, on the same port, and Jetstream picks its firehose up from the last event it had, as the event log says.

Run as it is, it differs from Cirrus where it does on the network: a `deleteRecord` in a space that doesn't exist answers 200, not `SpaceNotFound`. It has no AppView configured, so `app.bsky.*` calls through it fail. On Windows, where a file name can't hold a colon, it keeps each account under its DID with underscores for colons.

#### Several reference PDSes

Most people on the network are on a multi-user PDS run by someone else, and two people are often on two different ones, as they would be at two hosting providers. A sandbox can run several reference PDSes for that: an account names the one it's on, and an app's cross-server paths, such as a guest on another server reading a private event with a space credential, run against the code bsky.social runs at both ends.

```ts
const bob = await terrarium.createAccount({ name: "bob", engine: "reference" }); // bob.reference.test, at https://reference.terrarium.test
const eve = await terrarium.createAccount({ name: "eve", pds: "east" }); // eve.east.test, at https://east.terrarium.test
const west = await terrarium.startReferencePds("west"); // no accounts on it yet, for an app's sign-up flow

terrarium.referencePdses(); // [{ name, endpoint, did, handleDomain, local? }] for reference, east and west
```

```bash
terrarium accounts create eve --pds east       # --pds puts it on the reference engine
terrarium reference-pdses start west           # one with no accounts yet
terrarium reference-pdses                      # each one's name, URL, DID, handle domain and local port
```

Or in the [Vite plugin](#in-a-vite-dev-server), started before the config's accounts if they aren't running:

```ts
terrarium({
  referencePdses: ["west"],
  accounts: { bob: { engine: "reference" }, eve: { pds: "east" } }
});
```

Each is made from its name as the one reference PDS is from `reference`, which is still the one an account is on when it names none, at the same address, with the same data: `east` is at `https://east.terrarium.test`, its DID is `did:web:east.terrarium.test`, and it vouches for handles under `.east.test`. Each is a process of its own, with its own secrets and rotation key, its own database and blobs (in the state directory's `reference-pdses/east` folder), and its own port, the next of the PDS ports when it's first started, kept after that. Nothing is shared between them but the sandbox's PLC directory and network, so an account on one can't sign in at another, and each finds the other's accounts by their handles, as any server on the network would. The event log calls each by its name, `pds:east`, beside `pds:reference`.

One is started when an account first names it, or when `startReferencePds` asks for it, as `POST /reference-pdses`, `terrarium reference-pdses start` and the MCP tool `start_reference_pds` do; the control API's `/health` lists them too, and so the MCP tool `status`. With a state directory it starts again with the sandbox, with the rest, whether or not any account is on it. An account an app makes on one over XRPC, as a sign-up flow does, is that PDS's alone: its handle resolves, by its own host and by DNS, since the PDS answers for its own domain, and its writes reach Jetstream, but the sandbox doesn't list it among `accounts()`, as it lists only the groups it made.

A reference PDS's name is lowercase letters, digits and dashes, and shares the names of accounts and group hosts: a Cirrus account called `east` would have its PDS at `https://east.terrarium.test` too, and its handle, `east.test`, would be beside the domain the PDS vouches for. So a reference PDS can't be called after an account or a group host, nor an account after a reference PDS, and an account whose handle is under one's domain has to be on it. Each refusal comes before anything starts, and says what clashed.

### Atmosphere Groups

A sandbox can have a group host, for [Atmosphere Groups](https://tangled.org/atmospheregroups.org/spec) (`org.atgrp`, in beta): a group is an account of its own on a group host, which is its PDS, the authority for its spaces, and its OAuth server, where a member signs an app in as the group with what their roles allow. Terrarium runs Bluesky's reference host, [`bluesky-social/group-host`](https://github.com/bluesky-social/group-host) 0.16.0, or [one that's a Worker](#a-group-host-thats-a-worker), at `https://groups.terrarium.test` (its DID is `did:web:groups.terrarium.test`), its groups' handles are under `.groups.test` (`club.groups.test`), and its console, where a member approves an app, is at `https://groups.internal`. A deployed host's proxy sends every path but the host's own (`/xrpc/`, `/oauth/`, `/.well-known/` and `/img/`) to the console at the host's address, so apps link to console pages there, such as `/new` to make a group and `/g/<handle>` to run one: the sandbox sends those to the same page at `https://groups.internal`, since the console signs people in as an OAuth client, which it can't be at a `.test` name. A host with routes of its own beyond those four, which its own deployment's proxy sends it, names their prefixes in `paths` (`groupHost: { worker, console, paths: ["/experimental/"] }`), and the sandbox sends a path under one to the host too, so the host's own answer arrives, its 404 included. A prefix is matched by whole segments, as the four are: `/experimental` takes `/experimental/inboxes`, not `/experimentally`. Each is an absolute path, and not `/`, which would take every console page: the sandbox won't start with one that isn't. Without a console, the host is sent every path anyway.

The host is a Rust server, so it isn't in the package: you build it, with two small changes so its requests reach the sandbox, and Terrarium does the rest. Terrarium supports one version of it, 0.16.0, the one its tests run against: the script refuses a checkout of any other, and a build of an earlier one, such as 0.14.0, which an earlier Terrarium supported, still starts and makes groups, but isn't tested, and lacks what came since. The host and its console go together, so build both at 0.16.0: the address of the client metadata the console signs people in with moved since 0.14.0. A state directory a host at 0.14.0 wrote is taken up by one at 0.16.0, groups and all, but the host's own notes say there's no going back to an older one on it. In a checkout of the host at 0.16.0, on Linux, macOS or WSL, with Rust from `rustup`, run the script in Terrarium's repository at [`engines/group-host`](./engines/group-host):

```bash
git clone --branch v0.16.0 https://github.com/bluesky-social/group-host
sh path/to/terrarium/engines/group-host/build.sh group-host   # a few minutes, the first time
```

It copies `atproto-client` 0.15.0 from cargo's cache beside the host and makes two changes, each a patch in that directory. The host asks the servers others' data names (a member's PDS, an app's client metadata) through a client of that crate that ignores `HTTPS_PROXY`: it takes the proxy from the environment as the host's other clients already do. And the host trusts only the certificate authorities compiled into it: it trusts the system's too, which `SSL_CERT_FILE` names. Nothing else changes, and it still asks only `https`, at the addresses its guard allows. The script puts `terrarium-group-host` beside the binary, which is what Terrarium starts.

The console is a SvelteKit app in the host's `web` directory. Build it with Node, anywhere:

```bash
cd group-host/web && npm ci --ignore-scripts && npx svelte-kit sync && npm run build
```

Then tell Terrarium how to start both:

```ts
const terrarium = await createTerrarium({
  groupHost: {
    command: [
      "wsl",
      "-e",
      "/home/me/group-host/target/release/terrarium-group-host"
    ], // or the path itself, off Windows
    console: ["node", "C:/src/group-host/web/build"]
  }
});

await terrarium.createAccount({ name: "alice" });
await terrarium.createAccount({ name: "bob" });

const club = await terrarium.createGroup({
  name: "club", // club.groups.test
  founder: "alice", // its first admin
  joinPolicy: "approval", // or "open", or "invite"
  roles: [
    { id: "poster", permissions: ["repo:com.example.post"], canAssign: [] }
  ],
  members: { bob: ["poster"] } // each asks to join, and is let in with its roles
});
```

Terrarium gives the host its settings, a data directory in the state directory's `groups` folder (a temporary one in memory), a proxy of its own, which hands everything the host asks to the sandbox and refuses anything else, and a DNS server of its own, at the proxy's address over UDP, named in the host's `DNS_SERVERS`: the host looks up a lexicon's `_lexicon` record there, to read an app's permission set or a space's type, and the server answers that and a handle's `_atproto` record from the sandbox's own, as the sandbox answers them over DNS-over-HTTPS, and refuses everything else. Anyone in the sandbox may start a group (`INVITE_REQUIRED=false`), with no invite code. It starts the console beside it, and publishes Atmosphere Groups' lexicons from an account at `atgrp.org`, so a member's PDS finds `include:org.atgrp.authParticipate` when an app asks for it. `createGroup`, `joinGroup` and `admit` do what members' apps do, over the network: service auth from each person's own PDS, and a group token from the host for writing roles and memberships as the group, never the host's database. A membership is two records, as Atmosphere Groups has it: the group's `org.atgrp.membership`, and the member's own `org.atgrp.confirmation` in their own repo, which only their app writes and without which the host lists them as not having accepted. So `admit`, and a group's `members`, write the group's side alone, leaving the member's for the app under test to write; `confirmMembership(group, account)` writes it as their app would. `createGroup` writes the founder's, as the app they made it with would, and `joinGroup` writes the joiner's when an open group lets them in at once. An invite-only group refuses anyone who asks, and a host lets the group write a membership only for someone who asked, so `invite(group, account)` writes the group's invite in the account's inbox, as an admin's app does, and answers its URI: `joinGroup(group, account, uri)` redeems it, letting them in whatever the group's join policy. `createGroup` invites an invite-only group's members this way. What an app publishes as a group, such as a business's menu, is in the group's public repo, which a group token for one of its spaces doesn't reach: `seedGroup(group, records)` writes there as the founder's app does, signed in as the group over the host's OAuth for those records' collections, the founder approving it with their own service auth as they would at the host's console, so the host checks their roles as it checks any app's. A record whose `rkey` is already there is replaced. `groupSession(client, person, group, scope)` is that sign-in, for calling any of the host's methods as the group. A group's handle resolves as anyone's does, by its host's `/.well-known/atproto-did`, over DNS and at Slingshot's address; its public repo is on Jetstream, and the pictures in it are at Bluesky's image CDN address, as an account's are. With a state directory, its groups survive a restart, at the host, in the PLC directory and in Jetstream's history alike.

The host and its console aren't handed the environment Terrarium runs in, since in CI that's where a job's secrets are, and either may be code from a pull request. They get what any program needs to run (`PATH`, the home and temporary directories, the locale and time zone, that it's in CI) and their settings. Whatever else yours reads, give it by name in `env`:

```ts
groupHost: {
  command: ["./target/release/my-group-host"],
  console: ["node", "web/build"],
  env: { DATABASE_URL: process.env.DATABASE_URL ?? "" }
}
```

Both get it, over the settings Terrarium chooses, such as `INVITE_REQUIRED`, but it can't change where they are or what they reach: naming `PORT` or `HTTPS_PROXY`, say, is an error. The reference PDS's process is handed as little, so a `PDS_` variable meant for a real one doesn't reach it. `NODE_OPTIONS` isn't passed on to a group host or its console; the reference PDS, which is Terrarium's own code, still gets it, so that it finds its modules as your process does.

In the [Vite plugin](#in-a-vite-dev-server), the same goes in `groupHost`, and a project's groups in `groups`, made once their founders and members are, and left as they are once they're there:

```ts
terrarium({
  groupHost: { command: [...], console: [...] },
  accounts: { alice: {}, bob: {} },
  groups: {
    club: {
      founder: "alice",
      members: { bob: [] },
      // Written to its public repo every time the sandbox starts, as an account's records are.
      records: (club) => [{ collection: "com.example.menu", rkey: "self", record: { club: club.did } }]
    }
  }
});
```

An app signs in as a group as it signs in as anyone, by its handle: the host sends the page to its console, where a member signs in as themselves at their own PDS and signs the app in as the group, and the app's token response names the member beside the group, as `member`. Under Playwright, `signInAsGroup` does what the member would:

```ts
import { route, signInAsGroup } from "@saeris/terrarium/playwright";

await page.getByRole("button", { name: "Sign in as a group" }).click(); // your app's own
await signInAsGroup(page, bob, club);
```

The app gets what it asked for as far as the member's roles allow, and the host checks those roles again at every write. Its own permission sets have to be published in the sandbox for the host to read them, as [lexicons](#atproto-spaces) are. Give each a `detail`: atproto lets a permission set leave it out, but the reference host at 0.16.0 fails to show a member the request of an app that asks for one without, and its console says the sign-in request has expired.

| Where the host runs | Works                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| WSL 2, from Windows | Tested. The command starts `wsl` (`wsl -d <distro> -e <path>`): Terrarium passes its settings through `WSLENV`, and listens for the host on the WSL network's address alone, not the LAN's. Keep the host on WSL's own disk; its data may be on Windows'. Windows' firewall has to let WSL in on that adapter: Terrarium checks from the host's distribution before it starts the host, and says so if it doesn't |
| Linux               | Expected to, with the host's own path as the command; not tested                                                                                                                                                                                                                                                                                                                                                  |
| macOS               | Expected to, likewise; not tested                                                                                                                                                                                                                                                                                                                                                                                 |
| Windows, natively   | Not tried: the host isn't built for it                                                                                                                                                                                                                                                                                                                                                                            |

Set `TERRARIUM_GROUP_HOST_LOG=info` (or another level, as `RUST_LOG` takes it) to see the host's logs. A process in WSL outlives the `wsl.exe` that started it, so `terrarium-group-host` stops the host when Terrarium closes its input: start the host through it.

A host that can't start fails the sandbox's start, rather than holding it: at once when its command can't be run or it stops, and after a minute when it isn't answering by then. So does its console. The error names the host and the command, and says how it ended or how long it was given, and the last of what it printed.

#### A group host that's a Worker

A group host written for Cloudflare Workers runs under Miniflare instead, on the real `workerd`, as each Cirrus account does. Give Terrarium its bundle, as `wrangler deploy --dry-run --outdir <dir>` builds it, or as `cf build` leaves it in `.cloudflare/output/v1/workers/default/bundle/`, and the bindings its config declares, in place of a command:

```ts
const terrarium = await createTerrarium({
  groupHost: {
    worker: {
      script: "../my-group-host/dist/index.js", // the bundle's entry module
      compatibilityDate: "2026-09-01",
      durableObjects: { GROUP: "GroupDO", HOST: "HostDO" }, // each binding, and the class the bundle exports for it
      r2Buckets: ["BLOBS"],
      secrets: ["PLC_ROTATION_KEY", "SIGNING_KEY"],
      vars: { GROUP_FOUNDERS: "did:plc:…" } // its own, as its config's variables
    },
    console: ["node", "C:/src/group-host/web/build"] // the reference's, as for a command
  }
});
```

Its variables are the settings a command is given, by the reference host's names: `PUBLIC_URL`, `PLC_URL`, `HANDLE_DOMAIN`, `HANDLE_RESOLVERS`, `CONSOLE_URL`, `RATE_LIMITS`, `INVITE_REQUIRED`, `PDS_CRAWLERS` and `ACTOR_SEARCH`, with its own `vars` over them. Those can change the sandbox's choices, such as who may found groups (`INVITE_REQUIRED`, `false` so anyone may), and add settings of the host's own, but not `PUBLIC_URL`, `PLC_URL`, `HANDLE_DOMAIN` or `CONSOLE_URL`, which say where it is and what it reaches, nor one of its `secrets`: a Worker given one of those doesn't start. Each name in `secrets` is bound to a secp256k1 private key as 64 hex digits, made the first time the sandbox starts it and kept in the state directory's `groups` folder (`secrets.json`), beside its Durable Objects, each SQLite-backed, and its R2 buckets: so its groups and its own identity survive a restart. Without a state directory they're in memory. Everything it asks of anyone goes to the sandbox through Miniflare's outbound service, and anything the sandbox doesn't own is refused. It answers at `https://groups.terrarium.test` and at every group's handle under `.groups.test`, with nothing to set up for each, and on this machine at `127.0.0.1` (on `port`, or a free one), where its console reaches it.

#### Several group hosts

A sandbox can run more than one group host, to test a group moving from one to another, say. Give `groupHost` a list, and each host but one a `name`, which its addresses are made from as the one host's are from `groups`: a host called `guilds` is at `https://guilds.terrarium.test` (its DID is `did:web:guilds.terrarium.test`), its groups' handles are under `.guilds.test`, and its console, if it has one, is at `https://guilds.internal`. Each has its own settings, ports, keys and data (in the state directory's `group-hosts/guilds` folder), and they all share the sandbox's PLC directory, PDSes and Jetstream. Commands and Workers can be mixed. A name is lowercase letters, digits and dashes, and not an account's, whose PDS would be at the same address.

```ts
const terrarium = await createTerrarium({
  groupHost: [
    { worker }, // groups.terrarium.test
    { name: "guilds", worker } // guilds.terrarium.test
  ]
});

await terrarium.createGroup({ name: "club", founder: "alice" }); // club.groups.test, on the first host
const crew = await terrarium.createGroup({
  name: "crew", // crew.guilds.test
  founder: "alice",
  host: "guilds"
});
```

`createGroup` makes a group on the host its `host` names, the first when left out. Where a group is after that is its DID document's to say, as on the network: its `endpoint` and `handle` are the PDS and handle the document names now, so a group moved to another host by the standard migration flow is listed there, under its new handle, by `group` and `groups`. `invite`, `joinGroup`, `admit` and `confirmMembership` go to the host its `endpoint` names, and `signInAsGroup` approves on that host's console. `serviceAuth`, `writeAsGroup` and `groupSession` call whichever host they're given: `{ fetch: terrarium.fetch, host: crew.endpoint, did: "did:web:guilds.terrarium.test" }`. `terrarium.groupHost` is the first host's URL. A group's handle resolves as its host answers for it, at the handle's `/.well-known/atproto-did` and in its `_atproto` lookups alike, including a group an app made on a host directly; Terrarium's own list (`groups()`, and the helpers that take a group's name) has only the groups `createGroup` made.

### On a LAN

One machine runs the sandbox, and everyone else develops against it from their own laptops, as at a hackathon. Start it on an address the others can reach (its LAN address, or `0.0.0.0` for all of them), and let the control API's port (2580), Jetstream's (2584) and the proxy's (2586) through that machine's firewall. The PLC directory's port (2582) and the PDS ports (from 2600) matter only to clients nothing intercepts, such as `curl` at an account's `local` address, which the control API gives at the address its caller reached it by:

```bash
terrarium start --host 0.0.0.0           # then the others use http://<its LAN address>:2580
```

That's its IP address: [the control API](#the-control-api) doesn't answer at a machine's name, such as `my-laptop.local`, unless the sandbox was started with that name as its `--host`.

On each laptop, with `TERRARIUM_URL=http://<that address>:2580` or `--url`:

```bash
terrarium run "yarn dev"                                  # the dev server reaches the sandbox at the network's addresses
terrarium apps add myapp.internal http://<this laptop>:5173   # every PDS reaches the app at https://myapp.internal
terrarium browser https://myapp.internal                  # Chrome, through the sandbox's proxy
```

`terrarium browser` starts Chrome (or Edge, Brave or Chromium; `--chrome` for another) on the sandbox's proxy, trusting the certificates it makes for the sandbox's hosts, in a profile of its own that it keeps between launches, signed in to no one. PDS sign-in pages at `https://<name>.terrarium.test`, apps at `.internal` hosts, and Jetstream at Bluesky's addresses all load as they would on the network, and everything else goes through the proxy untouched. Nothing is installed on the laptop, and its everyday browser profile isn't touched. To use another browser, install the proxy's certificate authority from `http://<that address>:2586/ca.pem` and set that address as its HTTP and HTTPS proxy. `curl` takes the same two as `--cacert` and `--proxy`, and Windows' own also needs `--ssl-no-revoke`, since the authority publishes no revocation list; [`terrarium run --proxy`](#in-a-program-that-isnt-node) sets both for a command.

A browser on the proxy trusts the certificates the proxy makes, so keep it out of your own accounts. On Windows, Edge signs a new profile in to the Microsoft account Windows is signed in with, by itself, and syncs your settings, startup pages and site permissions into it, unless it's started with `--disable-features=msImplicitSignin`. Chrome signs a profile in when someone signs in to a Google site in it. `terrarium browser` starts every browser with that switch and with `--disable-sync`, which keeps anything from syncing even if someone signs in, and anything else you start on the proxy needs both, including Edge under Playwright, which passes `--disable-sync` but not the other. Chromium keeps only the last `--disable-features` it's given, so one you pass to Playwright replaces Playwright's own list: pass that list with `msImplicitSignin` added. A profile an earlier `terrarium browser` made may be signed in already: delete it from `terrarium-browser` in your system's temporary directory.

The app is reached at its own address with the path, query and headers it was asked for, fetch metadata included, so a browser's navigation back to an OAuth callback arrives as a navigation. Its `Host` is the one it was asked for, `myapp.internal`, as a reverse proxy sends it, since frameworks build a request's URL from it and check a form's or a sign-in's `Origin` against that: a Vite dev server refuses a host it doesn't know, so add it to `server.allowedHosts` (the [Vite plugin](#in-a-vite-dev-server)'s `app` does). `x-forwarded-host` says the same, and `x-forwarded-proto` that it was asked for over `https`, which a dev server serving plain HTTP doesn't know by itself: an app that builds URLs from its configuration should be configured as `https://myapp.internal`. A WebSocket a browser on the proxy opens to it is carried through too, so a dev server's hot reloading works at `https://myapp.internal` as it does at its own address. An app at `localhost`, such as one using atproto OAuth's loopback client, is reached by the browser directly, as Chrome doesn't proxy loopback addresses.

### Seeding

A seed file is a list of records, or an object with a `records` list. `$type` defaults to the collection, and a record without an `rkey` gets a TID. A record whose `rkey` is already in the repo is replaced, so a fixture can be changed and applied again.

```json
{
  "records": [
    {
      "collection": "app.bsky.actor.profile",
      "rkey": "self",
      "record": { "displayName": "Alice" }
    },
    { "collection": "com.example.note", "record": { "text": "hello" } }
  ]
}
```

### The control API

The CLI is a thin client for the running sandbox's control API on `http://127.0.0.1:2580`, which `curl` can use as well:

| Request                                                                                 | Does                                                        |
| --------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `GET /accounts`                                                                         | Every account                                               |
| `POST /accounts` `{ name, handle?, password?, engine?, pds? }`, or a list, made at once | A new account, on its own Cirrus or a reference PDS         |
| `GET /accounts/:name`                                                                   | One account                                                 |
| `POST /accounts/:name/records`                                                          | Seed records, as in a seed file                             |
| `POST /accounts/:name/lexicons` `[{ lexicon, id, defs }]`                               | Publish lexicons from the account                           |
| `GET /reference-pdses`, `POST /reference-pdses` `{ name? }`, or a list, started at once | The reference PDSes, and a new one with no accounts yet     |
| `GET /reference-pdses/:name`                                                            | One reference PDS                                           |
| `GET /groups`, `POST /groups` `{ name, founder, joinPolicy?, roles?, members?, host? }` | The group hosts' groups, and a new one, or several at once  |
| `GET /groups/:name`                                                                     | One group, with its host's `local` address                  |
| `POST /groups/:name/join` `{ account }`, `/admit` `{ account, roles? }`                 | An account asks to join, then its founder lets it in        |
| `POST /groups/:name/confirm` `{ account }`                                              | The account's side of its membership, as its app writes it  |
| `GET /jetstream`                                                                        | Which faults are switched on                                |
| `POST /jetstream/pause`, `/jetstream/resume`                                            | Hold events back, then release them                         |
| `POST /jetstream/ignore/:name`, `/heed/:name`                                           | Stop, then start, carrying an account                       |
| `GET /hosts`                                                                            | Every host a PDS, group host, console or app is at          |
| `GET /apps`, `POST /apps` `{ host, url }`                                               | Apps elsewhere on the LAN, put inside the sandbox           |
| `DELETE /apps/:host`                                                                    | Take an app out                                             |
| `GET /proxy`                                                                            | The proxy's port, its certificate, and whether it refuses   |
| `GET /events?since&until&kind&component&failed&expected&limit&format=text`              | The [event log](#the-event-log), filtered                   |
| `GET /events/summary?since&until&component&format=text`                                 | Counts, the latest failures, and what's in flight           |
| `GET /events/:seq`                                                                      | One event in full                                           |
| `POST /events/marks` `{ label }`                                                        | A mark, to read since                                       |
| `GET /health`                                                                           | The PLC and Jetstream URLs, and how many accounts there are |

A body is JSON, sent with `content-type: application/json` (with `curl`, `-H "content-type: application/json"`); any other type gets a `415`.

It has no password, and gives out every account's, so it answers no web page but one of its own: a request from a page of another origin gets a `403`, another port on the same machine included, and so does one that reached it by a name other than `localhost` or the `host` the sandbox was told to listen at, since a page's own name can be made to resolve to your machine. Reach it by IP address from anywhere else. Other programs on the machine, and anyone who can reach its port on a [LAN](#on-a-lan), are let in.

### The event log

Everything the sandbox sees goes in one log, always on, so finding out why something failed doesn't mean instrumenting it: every request it routes, with where it came from and where it went (a PDS, a group host, the PLC directory, a stand-in, a mounted app, the real network, or refused), its status and how long it took, how it was authenticated, and why it was refused; each PDS, group host and console starting, stopping or crashing, and what it prints; the PLC directory's operations, taken or refused and why; what each host's firehose said and what Jetstream did with it; and marks a test drops in. Each event is one line, and filters apply in the sandbox, so a reader pays for the lines it asked for.

```bash
terrarium events --failed                   # what went wrong: the latest 50
terrarium events --expected                 # what was refused as the protocol expects, which --failed leaves out
terrarium events mark "signs in"            # then, after doing it:
terrarium events --since "signs in" --component host:groups
terrarium events summary --since "signs in" # how many of each, the latest failures, and what's in flight
terrarium events show 36                    # one event in full, as JSON: its headers, and the start of a refusal's body
```

```text
#36 07:28:16.462 ! request pds:alice→host:groups GET groups.terrarium.test/xrpc/org.atgrp.listJoinRequests 400 8.1ms GroupNotFound: no such group here [Bearer iss=did:plc:ifsytfajf7f3xlmibj4rsrho aud=did:web:groups.terrarium.test lxm=org.atgrp.listJoinRequests iat=now-0.462s exp=now+299.538s]
```

That's alice's PDS proxying an app's call to a group host, which refused it. `!` marks what went wrong, and a failed request's line says how it was authenticated: each JWT's claims (a bearer token, a DPoP proof, an OAuth client assertion in a form body), with `iat` and `exp` beside the sandbox's clock when the request arrived. `iat=now+0.004s` is a token stamped four milliseconds in the sandbox's future, which a server checking against that clock refuses. Times are UTC. `--json` prints events as JSON.

A refusal isn't always a failure: some are the protocol working, and every correct client meets them. Those are marked `~` instead, left out of `--failed` and of what a summary counts as failed, and counted by name on a line of their own (`refused as the protocol expects: 4 use_dpop_nonce, 1 RecordNotFound`), since many of one can still be a client that isn't learning from it, and a missing record can still be the cause:

| `expected`                         | What was refused                                                                                                                                                                             |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `use_dpop_nonce`                   | A DPoP client's first request to a server, which it sends again with the nonce it's given                                                                                                    |
| `ExpiredToken`                     | A token that had run out, whatever the server calls it, which the client refreshes. One refused before then, or whose expiry the log can't read, such as Cirrus's OAuth tokens, is a failure |
| `RecordNotFound`, `HandleNotFound` | A lookup of a record or handle that isn't there                                                                                                                                              |
| `CursorTooOld`, `UpgradeRequired`  | Jetstream telling a client to backfill, and answering a plain `GET` that it takes a WebSocket there                                                                                          |

A request goes in the log once it's answered, so a hang would leave nothing there. The summary ends with the requests in flight for over two seconds now, oldest first, the first five: each one still waiting for its answer, or answered but not yet delivered by the proxy for browsers, which keeps a request in flight until its answer has been written to the browser's connection or the browser has gone:

```text
in flight over 2s: 3 answered but not delivered, 4 waiting for an answer:
#4 answered, not delivered for 2.5s: proxy→app:slow.example.test GET slow.example.test/xrpc/app.bsky.feed.getTimeline
#5 answered, not delivered for 2.5s: proxy→app:slow.example.test GET slow.example.test/xrpc/app.bsky.feed.getTimeline
waiting for 2.5s: msw→app:stalls.example.test GET stalls.example.test/feed/0
waiting for 2.5s: msw→app:stalls.example.test GET stalls.example.test/feed/1
waiting for 2.5s: msw→app:stalls.example.test GET stalls.example.test/feed/2
…and 2 more.
```

An answered one's `#seq` is its event, which says what the sandbox answered. No ordinary request takes two seconds in the sandbox, and streams are never listed: a WebSocket, a firehose or a Jetstream subscription isn't a request waiting on an answer, and a streamed body's request is answered once its headers are. A long poll would be, as waiting. `terrarium.events.inFlight()` gives every request in flight, however young, as `{ time, from?, to, method, url, phase, seq?, ms }`.

In a test, mark each one, and ask about its own events:

```ts
beforeEach(({ task }) => {
  terrarium.events.mark(task.name);
});

const failures = await terrarium.events.list({
  since: "signs in", // a mark's label, or a seq
  failed: true
});
const summary = await terrarium.events.summary({ since: "signs in" });
const full = await terrarium.events.get(failures[0].seq);
```

`list` takes `since` and `until` (a seq, or the label of a mark, its latest), `kinds` (`request`, `lifecycle`, `output`, `plc`, `firehose`, `jetstream`, `mark`), `component` (`pds:alice`, or `pds` for every PDS, `host` for every group host), `failed`, `expected`, and `limit` (the latest 50 by default). A list never carries headers or bodies; `get` does, for one event. An event is `{ seq, time, kind, from?, to?, failed?, expected?, data }`, where `data` depends on its kind, and `time` is the sandbox's clock in milliseconds. `formatEvent` and `formatSummary` give the lines the CLI prints.

What the log keeps has its secrets taken out first, in memory and in the file alike. Where what's safe can be listed, only that is kept, and the rest shows as `[redacted]` beside its name:

- **Authentication**: an event says that a token, cookie, DPoP proof or client assertion was sent, and a JWT's `iss`, `sub`, `aud`, `lxm`, `iat` and `exp`, never the JWT.
- **Headers**: every header's name, and the values only of those known to be safe and useful, such as `content-type`, `origin`, `atproto-proxy`, `dpop-nonce`, `www-authenticate` and the `access-control-*` and rate limit ones.
- **URLs**, a request's own and any in `Referer`, `Location`, `Content-Location` and `Link`: every parameter's name. An XRPC call's values are kept but for those named like a secret (`token`, `code`, `key`, `password` and the like), since an app's own lexicon names its parameters and its credentials go in headers. Any other URL's are kept only for names known to be safe, such as OAuth's `client_id` and `error`. A fragment, user and password are left out.
- **Refusals**: a JSON body's `error`, `message` and `error_description`, and how many other fields it had (`otherFields`); of any other body, the first 4 KB of what it says. No other body is read, but for a form's `client_assertion`, and each is read from a copy, so the real reader gets its body as it comes.

Text can't be listed: a refusal's reason, an error's message, a URL's path and what a process prints are searched instead, for JWTs, for runs of 32 or more letters and digits that look like a token, and in all but the path for values named like a secret (`password=…`, `"accessJwt":"…"`). A short secret that isn't named that way, such as a password printed by itself or in a sentence, isn't found. A file written by an older Terrarium, which kept more, is cleaned the same way when the sandbox next starts from it.

So the file is made to be uploaded, but it isn't anonymous: it says what the run did, with its URLs, hostnames, handles, DIDs, record keys, test names, and whatever else its processes printed. Treat it as you would the job's own log.

The last 10,000 events are kept, and with a state directory they're in `events.jsonl` too, so a sandbox started again goes on from where it stopped. A long run makes more than that, and a summary since a mark whose events have been dropped says how many are gone (`dropped`); a list since a mark the log no longer has says it may have been dropped. What the log can't see, such as one Durable Object calling another inside a host, is in [the architecture document](./docs/architecture.md#what-the-event-log-sees). `terrarium.fetch(request, { from })` and `outbound(terrarium, { from })` name who a request came from, for code that hands the sandbox requests itself.

### For coding agents, over MCP

`terrarium mcp` serves a running sandbox to a coding agent as [MCP](https://modelcontextprotocol.io) tools over stdio, so it can find out why something failed, and drive the sandbox, without shelling out or reading logs. Like the CLI, it's a thin client of the control API at `--url` (or `TERRARIUM_URL`): it starts nothing, and when no sandbox is running every tool says so and how to start one. It needs the MCP SDK beside Terrarium:

```bash
npm install --save-dev @modelcontextprotocol/server
claude mcp add --scope project terrarium -- npx terrarium mcp   # Claude Code; on Windows: -- cmd /c npx terrarium mcp
```

Or, for any MCP client, in its config (Claude Code's is `.mcp.json`):

```json
{
  "mcpServers": {
    "terrarium": { "command": "npx", "args": ["terrarium", "mcp"] }
  }
}
```

| Tool                                                                                           | Does                                                                                                                            |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `events_summary`, `events`, `event`                                                            | The event log: a summary with what's in flight (start here, since a mark), a filtered list, one event in full                   |
| `status`, `accounts`, `groups`                                                                 | What's running: URLs and ports, accounts, groups                                                                                |
| `mark`, `create_account`, `seed_records`, `create_group`, `group_member`, `seed_group_records` | Drop a mark; make accounts and fill them; start groups, invite, join, admit and confirm members, and fill a group's public repo |
| `start_reference_pds`                                                                          | Start a reference PDS with no accounts yet, as for an app's sign-up flow                                                        |
| `jetstream`                                                                                    | Pause, resume, ignore or heed, as on the CLI                                                                                    |

The first six only read, and say so in their annotations, so a client can allow them without asking. Answers are the event log's lines, not JSON dumps, and a list says when there's more and how to ask for it, so a diagnosis (a summary since a mark, then one failure in full) is a couple of thousand characters. Nothing secret is shown beyond what the event log keeps: `accounts` leaves passwords out unless asked for them with `passwords: true`, and an account made through `create_account` comes back without one.

### A failing test's evidence

Under Vitest, a failing test can bring what went wrong in the sandbox while it ran, so whoever reads the failure needn't know the log is there. In a [setup file](https://vitest.dev/config/setupfiles):

```ts
import { evidence } from "@saeris/terrarium/vitest";

evidence(process.env.TERRARIUM_URL); // the sandboxes open in this process, and the one at this URL if it's set
```

Each test then drops a mark labelled with its full name as it starts, and a test that fails gets one more error, printed beside its own by the default reporter (in a CI log too) and kept in the JSON and JUnit reports. Here an assertion failed because signing in hadn't worked:

```text
 FAIL  src/profile.spec.ts > a profile > shows the display name after saving it
TerrariumEvents: During this test the sandbox saw 2 events (#9–#10: 2 request), 2 failed, 0 on stderr:
#9 08:43:50.586 ! request msw→pds:alice POST alice.terrarium.test/xrpc/com.atproto.server.createSession 401 46.2ms AuthenticationRequired: Invalid identifier or password
#10 08:43:50.643 ! request msw→pds:alice POST alice.terrarium.test/xrpc/com.atproto.repo.putRecord 401 12.7ms AuthenticationRequired: Invalid authentication token [Bearer]
More: terrarium.events.list({ since: "a profile > shows the display name after saving it" })
```

It shows the first ten failures and the last five lines on stderr since the mark, counts the rest and what was [refused as the protocol expects](#the-event-log), and says how to read more: the mark's label is a `since` for `events.list`, or for `terrarium events` with a sandbox at a URL. A line printed more than once is shown once, where it was first printed, with how many times (`(×3)`), so a process that prints the same lines for every request, as the reference PDS does in a dev server for each first DPoP request, can't push out a line printed between them. Then come the requests in flight for over two seconds, as in [the summary](#the-event-log), so a test that timed out waiting on a request the sandbox never answered, or one the proxy never delivered, says so:

```text
 FAIL  src/feed.spec.ts > a feed > shows the timeline
TerrariumEvents: The sandbox saw nothing during this test.
in flight over 2s: 1 waiting for an answer:
waiting for 4.8s: msw→pds:alice GET alice.terrarium.test/xrpc/app.bsky.feed.getTimeline
More: terrarium.events.list({ since: "a feed > shows the timeline" })
```

When a long test makes more events than the log keeps, it says how many of the test's first events are gone. A passing test adds nothing. Tests that run at the same time against one sandbox can't have their events told apart, so a test that ran alongside others in its process names them, and a sandbox at a URL is said to hold other processes' events too, such as other test files'. A sandbox a test opens itself isn't read. It needs Vitest 5. Playwright Test isn't covered: a Playwright test can drop a mark and read the log itself, as above.

### Without an interceptor

The sandbox can also be called directly, without an interceptor or a server's ports: every service is reached through its `fetch`. Its PDSes still run on ports of their own on this machine, which is how Terrarium reaches them: each Cirrus account's `workerd` on a loopback port Miniflare picks, and the reference PDS, once an account needs it, on one that's free as it starts.

```ts
import { createTerrarium } from "@saeris/terrarium";

await using terrarium = await createTerrarium(); // in memory; pass { dir } to keep it
const alice = await terrarium.createAccount({ name: "alice" });

await terrarium.seed("alice", [
  { collection: "com.example.note", record: { text: "hi" } }
]);

const response = await terrarium.fetch(
  new Request(
    `${alice.endpoint}/xrpc/com.atproto.repo.listRecords?repo=${alice.did}&collection=com.example.note`
  )
);
// Disposed at the end of the scope. Or, with `const`: await terrarium.dispose();
```

Hand `terrarium.fetch` to a client that accepts a custom `fetch`, and `terrarium.connect` to one that takes a function to open a WebSocket. `terrarium.owns(url)` says which addresses are the sandbox’s, for wiring up another interceptor; requests to anything else are refused with a 502, never sent to the network. `terrarium.jetstream` has the same fault switches as the CLI.

`dispose()`, which the end of an `await using` scope calls, stops every PDS and lets go of every port, but a program can't wait for it on Ctrl+C while a Cirrus account is running. Miniflare, which runs each Cirrus's `workerd`, listens for SIGINT, SIGTERM and SIGHUP in the process from the first one on, and on any of them stops every `workerd` and ends the process there and then, with 130, 143 or 129. So a handler of the program's own, to close its browsers before the sandbox, say, runs only as far as its first `await` if it was added before the sandbox started, and not at all if it was added after. Miniflare has no option to leave the signal to the program. Nothing is left running either way: Miniflare stops `workerd` when the process exits, and the reference PDS stops when the process that started it does.

If something won't stop, such as a PDS whose temporary directory another program has open, `dispose()` lets go of everything else before it rejects, with an `AggregateError` naming each that didn't. A reference PDS that's still starting is stopped at once, and whatever was waiting on it is told the sandbox was disposed.

## 🎛 Configuration

| Option                               | Vite plugin       | CLI                                            | Default                                                          |
| ------------------------------------ | ----------------- | ---------------------------------------------- | ---------------------------------------------------------------- |
| State directory                      | `dir`             | `--dir`                                        | `.terrarium` (in memory for `createTerrarium()` without `dir`)   |
| Host every service is addressed by   | `host`            | `--host`                                       | `127.0.0.1`                                                      |
| Control API port                     | `port`            | `--port`                                       | `2580`                                                           |
| PLC directory port                   | `ports.plc`       |                                                | Two above the control API's: `2582`                              |
| Jetstream port                       | `ports.jetstream` |                                                | Four above: `2584`                                               |
| First PDS port                       | `ports.pds`       |                                                | Twenty above: `2600`, then one more per account or reference PDS |
| Proxy for browsers' port             | `ports.proxy`     |                                                | Six above the control API's: `2586`                              |
| Accounts, their records and lexicons | `accounts`        |                                                | None                                                             |
| Reference PDSes with no accounts yet | `referencePdses`  |                                                | None: each starts when an account names it                       |
| Requests to anywhere else            | `unowned`         | `--unowned` (`run`, and `start` for its proxy) | `"network"`                                                      |
| The dev server's host in the sandbox | `app`             |                                                | None: it isn't put in                                            |
| A group host, and how to start it    | `groupHost`       |                                                | None: no groups                                                  |
| Groups, their roles and members      | `groups`          |                                                | None                                                             |
| Sharing the dev server               | `share`           |                                                | Not shared until asked                                           |

The plugin's `dir` is relative to the Vite config. `ports` takes the PLC, Jetstream and PDS ports together, and the proxy's on its own. Any of them can be 0, for a free one. `ports` left out follow `port`, so a sandbox given a port of its own is clear of one on the usual ports, and `port: 0` makes them all free ones, as `--port 0` does whatever `ports` says: the control API then says where the rest are (`GET /health`), and `terrarium start`'s line of JSON, or its summary, where that is. With `ports.pds` at 0 each PDS is given a free port every time the sandbox starts. Otherwise a new PDS passes over a port something else has, and keeps the one it gets. A port you name, the first PDS port among them, or one a state directory keeps, is never moved: if something else has it, the start fails, saying which port it is and where it comes from. It fails the same way for a port that `fetch` and browsers refuse to connect to whatever listens there (the Fetch standard's "bad ports": 6000 and 10080 are the ones a sandbox is likeliest to meet), since nothing could reach the sandbox on it; and a new PDS passes over one of those too. A group host's ports are in `groupHost`: `port` for the host, `consolePort` for its console and, for a command, `proxyPort` for the proxy it sends its requests through (on the WSL network's address when it runs in WSL), each a free one when left out. `groupHost` can be a list of [several hosts](#several-group-hosts), each with its own ports.

Add your state directory to `.gitignore`: it holds every account's keys and password, and the proxy's certificate authority.

A sandbox doesn't start from a state directory it can't read whole: a file that's held by another program, belongs to another user, or was cut short is an error naming it, and is left as it is, rather than taken for an empty sandbox and written over. Put back a good copy, such as a CI cache's, or delete the directory to start again. Killed while it was making an account, it leaves that account's data without the account: making it again is refused, saying what to delete first, rather than made over what's there.

And a state directory is one sandbox's at a time: a second on it, such as another test file given the same `dir`, or `terrarium start` in a project whose dev server has a sandbox there, is refused at once with the process that has it, since each would write over what the other keeps. The directory's `sandbox.lock` says whose it is, and goes when the sandbox is disposed or its process ends. One left by a process that was killed doesn't have to be deleted: the next sandbox finds that process isn't running and takes the directory over.

## 🚧 Not yet

Every service the atmosphere has, what the sandbox runs for each, and where it differs from the network are mapped in [the architecture document](./docs/architecture.md).

- **A PDS’s firehose out of a Worker**: the only WebSocket `outbound` carries is Jetstream’s.
- **A Worker's WebSockets under a dev server**: `@saeris/terrarium/worker` carries `fetch` alone, so a Worker under `vite dev` that opens Jetstream gets the network's. Under Miniflare, `outbound` carries it.
- **A page's own requests at the dev server's address**: the Vite plugin translates where a browser is sent, by a redirect or by a page's script, not what a page's script fetches from a PDS or a form it posts there. Where a script sends it is translated only in a browser with the Navigation API (Chrome and Edge 102, Firefox 147, Safari 26.2), and none of it for a browser that doesn't take `.localhost` names to be this machine.
- **Node's own DNS in a test's own process.** Under `@saeris/terrarium/msw`, `_atproto` and `_lexicon` TXT lookups through `node:dns` aren't intercepted, only DNS-over-HTTPS and `/.well-known/atproto-did`, so a resolver that asks DNS first finds a real domain's own record before the sandbox's answer. A [preloaded process](#in-another-node-process)'s are, through `resolveTxt`, though not through `resolve(name, "TXT")`, `resolveAny` or a `Resolver` of its own.
- **Other Bluesky services**, such as the AppView's `public.api.bsky.app`.
- **An OAuth session as a group through atcute**: `oauthSession` signs an app in as an account, and `approve` approves on an account's own PDS, not on a group host's console. Under Playwright, `signInAsGroup` approves there, and `storedSession` then acts with the session the app stored.
- **Approving an OAuth sign-in on the reference PDS from another Node process**: `approve` and `oauthSession` work there on Cirrus alone, since Node's `fetch` sends `Sec-Fetch-Mode: cors` whatever a request asks, which the reference PDS's sign-in page refuses.
- **The PLC directory's rate limits and its stream of operations.** Terrarium's directory takes and refuses operations as `plc.directory` does, and says why in its words, but a test can make as many as it likes: `plc.directory` takes at most 10 a DID an hour, 30 a day and 100 a week. It pages through them at `/export`, but hasn't the WebSocket at `/export/stream`. And it takes a recovery stamped in the same millisecond as the operation before it, which `plc.directory` refuses but only clock skew brings about there.
- **A group host from the CLI's flags**: `terrarium start` and `terrarium run` take `groupHost`, a command or a Worker, from the Vite config alone, and `terrarium groups create` makes a group on the first host (the control API's `POST /groups` takes `host`).
- **Other bindings for a group host that's a Worker**, such as KV, D1, queues, service bindings or static assets: it's given Durable Objects, R2 buckets, secrets, variables and the reference host's settings.
- **Reference PDSes at different versions**: [several](#several-reference-pdses) run side by side, but every one runs the `@atproto/pds` installed beside Terrarium.

## 🤝 Contributing

The project uses [Vite+][viteplus] as a unified toolchain (Oxlint + Oxfmt + tsdown + Vitest) and [Bumpy][bumpy] for versioning and release.

```bash
vp install           # install dependencies
vp check --fix       # format + lint + typecheck (with autofixes)
vp test              # run Vitest
yarn bumpy add       # create a bump file for your PR
```

The tests take their ports and directories from the machine as they run, so the suite can run more than once at a time on one machine: from two worktrees, two coding agents on different branches, or beside a watcher. A test that needs ports gets them from `freePorts` or `sandboxPorts` in `src/__tests__/ports.ts`, never by number.

## 📣 Acknowledgements

- [Cirrus](https://github.com/ascorbic/cirrus) by Matt Kane, the PDS every account runs on.
- [atcute](https://github.com/mary-ext/atcute) by Mary, for `did:plc` operations and keys.
- [did-method-plc](https://github.com/did-method-plc/did-method-plc), `plc.directory`'s own code: the sandbox's directory is checked against its rules, and holds operations to its server's limits, ported from it.
- [Atmosphere in a Box](https://tangled.org/kandake.africa/atmosphereinabox/), whose lessons about running the Atmosphere locally shaped this one.
- [tinbase](https://github.com/tinbase/tinbase), for the shape: one process, real implementations, an in-process mode for tests.

## 🥂 License

Released under the [MIT license][license] © [Drake Costa][personal-website].

[npm_badge]: https://img.shields.io/npm/v/@saeris/terrarium.svg?style=flat
[npm]: https://www.npmjs.com/package/@saeris/terrarium
[ci_badge]: https://github.com/Saeris/terrarium/actions/workflows/ci.yml/badge.svg
[ci]: https://github.com/Saeris/terrarium/actions/workflows/ci.yml
[viteplus]: https://viteplus.dev/
[bumpy]: https://bumpy.varlock.dev/
[license]: ./LICENSE.md
[personal-website]: https://saeris.gg
