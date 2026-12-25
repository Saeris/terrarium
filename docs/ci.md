# Terrarium in CI

How to run a suite against a Terrarium sandbox in a CI job, what it costs there, and what to do so that a pull request from a stranger can't turn the job against you. The examples are for GitHub Actions, and the figures were measured on GitHub's hosted runners on 2026-12-22. The [README](../README.md#in-ci) has the short version.

## What a job needs

- **Node 24 or newer**, and an install of your dependencies. That's all: no Docker, no service containers, no hosts entries, no certificate to trust, no secret and no network beyond the install.
- **A runner.** Terrarium's own suite passes on `ubuntu-latest`, `ubuntu-24.04-arm`, `windows-latest` and `macos-latest`. On Linux, Cirrus's `workerd` needs glibc 2.27 or newer, and the reference PDS's `better-sqlite3` needs 2.29, so any current image does.
- **A browser, if you test with Playwright.** Playwright brings none: install the one it drives, with `npx --no-install playwright install --only-shell chromium`.
- **Install scripts, if you turn them off.** Terrarium has none of its own. Of what it installs, `workerd` runs one, to set up its binary. `@atproto/pds`, which only the reference PDS needs, adds two: `better-sqlite3`, which fetches or builds a native module, and `protobufjs`.

## Running the suite

Wrap the command that runs your tests in [`terrarium run`](../README.md#in-another-node-process):

```yaml
- run: exec node_modules/.bin/terrarium run "npm test" --unowned refuse --timeout 600000
  shell: bash
  timeout-minutes: 12
```

Each part of that line is there for a reason:

- **`exec`, and the path to the binary.** On Linux and macOS, a step that's cancelled or reaches its time limit signals only the step's own process. `exec` makes that `terrarium run`, which then ends the tests and the sandbox. Behind `npm`, `npx` or the step's shell it's never told, and everything is left running until the job is over.
- **`shell: bash`**, for `exec` on Windows too. Windows' default shell also reports every failure as exit code 1, so a timeout's 124 can't be told from a failed test.
- **`"npm test"`.** The command runs in a shell that hasn't `node_modules/.bin` on its `PATH`, so name a script, or `npx --no-install vitest run`.
- **`--unowned refuse` and `--timeout`**, which the next sections are about.

Terrarium tests itself this way on Linux, Windows and macOS, with a small project that installs it as yours would: [`fixtures/consumer`](../fixtures/consumer), run by [`consumer.yml`](../.github/workflows/consumer.yml). Every line of that workflow says what it's for. Its `test` job, without the two steps that fetch and install the tarball, is a workflow for a project of yours.

`terrarium run` starts a sandbox with the accounts your Vite config names, runs the command with every Node process in it pointed at the sandbox, and exits as the command did. Your code under test doesn't change: it resolves handles, asks `plc.directory`, signs in at each account's PDS and follows Jetstream at the addresses it uses in production, and the sandbox answers.

A suite that makes its own sandbox in `beforeAll` (`createTerrarium`, with [Mock Service Worker](../README.md#in-tests-with-mock-service-worker)) needs no wrapper, and one that tests a Vite app can use the [Vitest global setup](../README.md#testing-against-the-dev-server-with-vitest). The rest of this guide applies to all three.

When `CI` is set, as GitHub sets it, `terrarium run` and the global setup change in two ways:

- **They start a sandbox of their own on free ports**, and never use one that already answers at the usual address. So don't write `127.0.0.1:2580` into a test: read `TERRARIUM_URL` in the command, or `inject("terrarium")` in a Vitest test. To use a sandbox you started in an earlier step, name it with `TERRARIUM_URL` or `--url`, and the run fails if nothing is there.
- **Several can run at once** on one machine, each with its own sandbox. Give each its own `--dir` if they run in one directory.

`terrarium run` keeps its sandbox in `.terrarium`, accounts included, and starts from it the next time. So a suite that makes its own accounts fails a second run in the same checkout with "There's already an account called alice". A runner starts without one. Where two steps of a job each run the suite, give each a `--dir`.

A dev server started on its own, such as `vite dev` from Playwright's `webServer`, isn't changed by `CI`: it uses a sandbox that answers at its configured address, and starts one there if none does. Run Playwright under `terrarium run`, and the dev server uses that run's sandbox, which it finds through `TERRARIUM_URL`.

A [share](../README.md#sharing-the-dev-server-with-another-device) set in a Vite config opens nothing in CI.

## Keeping it fast

A sandbox costs nothing to make and under a tenth of a second to dispose. **The account is the unit of cost**: each Cirrus account is a `workerd` process of its own.

|                                                        | `ubuntu-latest`     | `ubuntu-24.04-arm` | `windows-latest` | `macos-latest` |
| ------------------------------------------------------ | ------------------- | ------------------ | ---------------- | -------------- |
| First Cirrus account                                   | 0.4 s               | 0.5 s              | 1.0 s            | 0.4 s          |
| Eight at once                                          | 2.1 s               | 2.1 s              | 6.0 s            | 2.1 s          |
| Memory for each `workerd`                              | 124 MB              | 120 MB             | 103 MB           | 116 MB         |
| A sign-in, a record                                    | 0.1 s, under 0.05 s | the same           | the same         | the same       |
| First reference PDS account                            | 1.4 s               | 1.8 s              | 2.6 s            | 2.7 s          |
| Each one after, on that PDS                            | 0.1 s               | 0.1 s              | 0.2 s            | 0.1 s          |
| Memory for a reference PDS                             | 250 MB              | 250 MB             | 210 MB           | 270 MB         |
| Installing Terrarium, `msw` and Vitest, nothing cached | 8 s                 | 8 s                | 10 s             | 11 s           |
| The same with `@atproto/pds`                           | 21 s                | 21 s               | 31 s             | 36 s           |

Medians of several runs each. The whole of Terrarium's consumer job (checkout, install, browser, and four tests using a Cirrus account, a reference PDS and Chromium) took about 35 s on `ubuntu-latest`, 70 s on `windows-latest` and 50 to 60 s on `macos-latest`, of which the tests were 4 to 10 s. What follows from the figures:

- **Share accounts between the tests of a file.** Four files of three tests took 6.3 s on `ubuntu-latest` with an account for each test and 3.6 s with one for each file, and between 41% and 53% less on every runner. Whether the sandbox was made for each test, each file or the whole run made no difference to speak of. Make a new account only for a test that needs a clean one.
- **Count memory by accounts alive at once.** Beside its `workerd`, each account adds about 30 MB to the process holding the sandbox. Eight Cirrus accounts and a reference PDS hold about 1.6 GB, or 1.2 GB on Linux with the pages they share counted once. A sandbox for the whole run keeps every account until the end, so on a small runner (macOS ones have 7 GB) prefer one for each file, which lets them go as it finishes.
- **Give the hook that starts a sandbox its own timeout**, 60 seconds, not your test timeout. The first account in a job can take two to three times the median, since nothing is in the file cache yet.
- **Accounts made together start two at a time** on a runner with four CPUs or fewer, and up to four on a larger one. Making them with `Promise.all` is right. Vitest's workers each count on their own.
- **Install the browser without `--with-deps` on GitHub's hosted images.** The headless shell started without it on all four, and it cost 10 s on x64 Linux, 20 s on arm and over three minutes on Windows. Keep it on an image of your own that lacks the libraries.
- **Cache npm's downloads if you install `@atproto/pds`**: it saves 5 to 8 s on Linux and Windows after what restoring takes. Without that package, restoring the cache takes about what it saves. Don't cache `node_modules` or a state directory: nothing checks either when it's restored.
- **On Windows, keep the state directory's path under 145 characters.** `workerd` can't open a file more than 260 characters from the root. On `windows-latest`, accounts started with a state directory whose path was 144 characters long and failed at 145, with an error that doesn't say why (`answered 500, not a WebSocket`). A checkout on a runner is nowhere near that: the consumer project's is 53.
- **Expect to wait for macOS.** On the day these were measured, each macOS job waited about ten minutes for a runner, where Linux and Windows waited seconds. Terrarium's own consumer job runs on macOS for pushes to `main` only.

## Keeping it bounded

Nothing in a test runner stops a suite that hangs, and a job's own limit defaults to six hours. Set three:

1. **Your test runner's timeouts**, for one test that hangs.
2. **`--timeout` on `terrarium run`**, in milliseconds, for a run that hangs anyway. At the limit it ends the command with every process the command started, closes the sandbox, says so in one line and exits with 124. The step fails like any other, so an `if: failure()` step after it still runs, the upload of the event log among them. Tried on all three systems with a Cirrus account, a reference PDS and Chromium open: exit 124, and nothing of the run's left.
3. **`timeout-minutes` on the step and on the job**, longer than the first two, for everything else: the install, the browser download, a runner that stalls.

When a job is cancelled, or a step reaches its `timeout-minutes`, the runner signals the step's own process and kills it about ten seconds later. With `exec`, that process is `terrarium run`: it passes the signal to the command and everything it started, kills what hasn't stopped after four seconds, and closes its sandbox. From the cancel to the step's end that took 2 s on Linux, 1 s on macOS and 9 s on Windows, and left nothing running.

Without `exec`, the same cancel on Linux took 13.5 s and left the sandbox, the tests, every `workerd` and the browser running. The runner clears them away when the job ends, so on a hosted runner the cost is the steps in between running beside them.

After a cancel `failure()` is false, so a step with `if: failure()` doesn't run, and a cancelled run's event log isn't uploaded.

What it can't do is survive being killed outright. After a SIGKILL of `terrarium run` itself, the command is left running, and on Linux and macOS so is each account's `workerd`. A hosted runner is thrown away with them. On a runner you keep, end runs with `--timeout` or SIGTERM, never `kill -9`.

## Security

A pull request from a fork runs the fork's code in your job, as the job's user. Terrarium doesn't contain that code, and nothing in the job can. What keeps it harmless is the workflow: it has nothing worth taking and no permission worth using.

**In the workflow:**

- **`pull_request`, never `pull_request_target`,** for anything that runs the pull request's code. The first gives a fork a read-only token and no secrets. The second gives it yours.
- **`permissions: contents: read`** at the top of the file, and more only on a job that needs it.
- **No secrets in a job that runs tests.** Terrarium needs none. A secret in a job's `env` reaches every step, every dependency's install script and every child process.
- **`persist-credentials: false`** on the checkout, or the job's token stays in `.git/config`, where the tests can read it.
- **Actions pinned to a commit**, since a tag can be moved to other code.
- **A hosted runner, or one made fresh for each job.** On a machine jobs share, one job's leftovers are the next one's surroundings.
- **Publishing in another workflow**, which never runs on a pull request and takes no cache or artifact from one.

**What Terrarium does about it in a job:**

- **It trusts no sandbox it didn't start.** With `CI` set, a run starts its own on free ports. Otherwise whatever answered at the usual address would be given your accounts and believed.
- **It listens on this machine only**, and its control API turns away a request that comes from a web page, or that names a host other than this machine.
- **It opens no public address.** A share in the Vite config is left closed, and says so.
- **`refuse` holds once it's asked for.** In a process, any `intercept` that asks to refuse makes the whole process refuse, whatever was set first, and under Playwright a redirect is held to the same rule as the request that led to it. With `terrarium run --unowned refuse`, the proxy of the sandbox it starts refuses too, so a browser launched with `launchOptions` is held as well. Use it in CI (and see the [table of interceptors](../README.md#keeping-everything-off-the-network)): a test that reaches the real network then fails instead of passing by luck, or writing to a real account.
- **The event log keeps no credentials.** Passwords, tokens and DPoP proofs are left out of `events.jsonl`, which is why it is safe to upload.
- **What it prints can't forge a workflow command.** A PDS's or a remote server's output is escaped before it reaches the job's log.
- **Its helper processes get a short list of environment variables**, not the job's whole environment. The command you run gets yours, since it's your suite.
- **State files are private to the user**, on Linux and macOS.

**What it doesn't do:**

- **`refuse` is a guard against accidents, not a cage.** It stops `fetch`, WebSockets and `node:dns` TXT lookups in the processes Terrarium intercepts. Code that opens its own socket, or a program Terrarium doesn't intercept, isn't stopped. Containing hostile code takes egress rules on the runner.
- **The control API has no password.** Any process on the machine can ask it for every account's password and keys. They are test accounts, and on a hosted runner the only other processes are your job's. On a shared machine, that is one more reason for a runner for each job.
- **The state directory holds every account's keys and password.** Upload `events.jsonl` from it and nothing else, and don't cache it.

Two settings outside the file matter as much: require approval before workflows run for outside contributors, and set the repository's default token permission to read-only.

## When a run fails

- **In the test's output:** with [`evidence`](../README.md#a-failing-tests-evidence) in a Vitest setup file, a failing test prints what went wrong in the sandbox while it ran.
- **In an artifact:** a sandbox with a state directory keeps its last 10,000 events in `events.jsonl`, one JSON event a line. `terrarium run` uses `.terrarium` unless `--dir` says otherwise. Upload that file by its own name, as [`consumer.yml`](../.github/workflows/consumer.yml) does. It needs no `include-hidden-files`, and without that option a hidden directory, or a glob into one, uploads nothing, so the keys beside the log can't follow it by accident.
- **Locally:** `CI=true` in your shell gets you the job's behaviour, free ports included.

## A suite that isn't Node

The interception above is for Node, Playwright and Miniflare. A Go, Rust or Python suite, or a script with `curl`, has two ways to the sandbox, and `terrarium run` sets both up.

**Local ports.** Every command is told where the sandbox is, which in CI is on free ports:

| Variable                  | Is                                                                                                    |
| ------------------------- | ----------------------------------------------------------------------------------------------------- |
| `TERRARIUM_URL`           | The control API: `GET /accounts` for each account's handle, DID, password and its PDS's local address |
| `TERRARIUM_PLC_URL`       | The PLC directory                                                                                     |
| `TERRARIUM_JETSTREAM_URL` | Jetstream's `/subscribe`                                                                              |
| `TERRARIUM_PROXY_URL`     | The proxy below                                                                                       |

This is enough for a suite that takes its endpoints from settings and never follows a DID document, since those name `https://alice.terrarium.test`, which resolves nowhere.

**The proxy.** With `--proxy`, the suite keeps its production addresses, as a Node suite does:

```yaml
- run: exec node_modules/.bin/terrarium run "go test ./..." --proxy --unowned refuse --timeout 600000
  shell: bash
```

It sets the proxy variables programs read (`HTTPS_PROXY` and its like) and points the ones that name trusted certificates (`SSL_CERT_FILE`, `CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE`, `NODE_EXTRA_CA_CERTS`, `DENO_CERT`) at a file of everything already trusted and the sandbox's own authority, removed when the run ends. With `--unowned refuse`, the proxy answers 502 for anywhere the sandbox doesn't own.

Two limits, both worth knowing before you rely on it:

- **Only a program that reads those variables is reached.** One that trusts the operating system's certificate store whatever the environment says refuses the sandbox's certificate: the `curl` in `C:\Windows\System32`, and Go before 1.27 on Windows and macOS. On Linux runners, curl, Python and Go read them.
- **`refuse` holds for what goes through the proxy.** A program that ignores the variables still reaches the network.

## Coming from a Docker-based sandbox

A sandbox such as [Snowglobe](https://github.com/OpenMeet-Team/snowglobe) runs the network's real services in containers, at addresses of its own that your app is given through settings, behind a certificate authority your app is told to trust. Terrarium runs each PDS as a process, emulates the PLC directory and Jetstream, and answers at the network's own addresses by intercepting what your suite asks for. In a job, that changes this much:

| With containers                                                         | With Terrarium                                                    |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------- |
| A Linux runner with Docker                                              | Linux, Windows or macOS, with Node                                |
| A step to bring the stack up, one to run the tests, one to take it down | `terrarium run "<tests>"`, or a sandbox made in `beforeAll`       |
| A setting for each service's address                                    | None. Leave your app's settings at their production values        |
| A certificate authority for Node and the browser to trust               | None for Node or Playwright                                       |
| Accounts and passwords read from a file the sandbox writes              | `createAccount`, the Vite config's `accounts`, or `GET /accounts` |
| Handles under the sandbox's own domain                                  | `alice.test`, or whatever handle you give an account              |
| Your own steps through the PDS's sign-in pages                          | `signIn(page, account)`                                           |

Moving a suite is mostly removing things: the steps that start and stop the stack, the endpoint variables, the certificate step, `ignoreHTTPSErrors`. Then add `@saeris/terrarium`, wrap the test command, and replace the seeded accounts with ones the suite makes.

Stay where you are, for now, if the suite depends on something Terrarium doesn't have:

- **A relay.** There is no merged `com.atproto.sync.subscribeRepos`, no `listReposByCollection` and no Tap. Jetstream is fed from each PDS directly. A client that opens the relay's address isn't answered by the sandbox, and with `refuse` it fails.
- **Mail.** Nothing catches a PDS's email, so a flow that waits for an emailed code can't finish.
- **The PDS's admin API, invites, or settings of your own**, and PDSes at different versions side by side.
- **A real AppView.** A handful of `app.bsky.actor` methods are answered and the rest get a 501. Answer what your app needs with handlers of your own.
