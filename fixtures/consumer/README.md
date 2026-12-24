# A project that tests with Terrarium

What [`consumer.yml`](../../.github/workflows/consumer.yml) tests on Linux, Windows and macOS: a project of its own, using npm, with Terrarium installed as the tarball the package publishes. It takes nothing from the repository around it.

A project of yours differs in one thing: it has `@saeris/terrarium` among its `devDependencies` and in its lockfile. Here it isn't, since it's built from the branch being tested. To run this one, build a tarball at the repository's root, and install it here:

```bash
yarn build:engines && yarn vp pack && yarn pack --out terrarium.tgz

cd fixtures/consumer
npm ci
npm install --no-save ../../terrarium.tgz
npx --no-install playwright install --only-shell chromium
npx --no-install terrarium run "npm test" --unowned refuse --timeout 300000 --port 0
```

`--port 0` starts a sandbox for the run, as in CI, rather than use one that's already running at the usual address. It's kept in `.terrarium`, accounts included, and started from again the next time. These tests make their accounts, so delete that directory between runs: a second one fails with "There's already an account called alice" otherwise.
