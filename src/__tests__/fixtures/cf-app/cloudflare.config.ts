import { bindings, defineConfig, exports } from "cf/config";

/** A Workers app that knows nothing about Terrarium, for startCfApp's tests: the Wrangler app's equal, configured with `cf`, with a Durable Object, and a greeting that says which mode it was built in. */
// oxlint-disable-next-line import/no-default-export -- cf reads a config from its module's default export
export default defineConfig(({ mode }) => ({
  worker: {
    name: "terrarium-fixture-cf-app",
    entrypoint: "index.js",
    compatibilityDate: "2026-09-19",
    exports: { Counter: exports.durableObject({ storage: "sqlite" }) },
    env: {
      COUNTER: bindings.durableObject({
        worker: "terrarium-fixture-cf-app",
        exportName: "Counter"
      }),
      GREETING: bindings.text(
        mode === "staging"
          ? "from cloudflare.config.ts, for staging"
          : "from cloudflare.config.ts"
      ),
      ORIGIN: bindings.text("https://app.example.com"),
      SECRET: bindings.secret()
    }
  }
}));
