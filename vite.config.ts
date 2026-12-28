import { defineConfig } from "vite-plus";
import { lint, fmt, mergeLint } from "@saeris/configs";
import manifest from "./package.json" with { type: "json" };

export default defineConfig({
  lint: mergeLint(lint, {
    // Projects of their own, whose dependencies aren't installed here.
    ignorePatterns: ["fixtures/**"],
    overrides: [
      {
        // The CLI and the processes Terrarium starts speak on stdout and stderr: what they print is what they're for.
        files: [
          "src/cli.ts",
          "src/run.ts",
          "src/reference-child.ts",
          "src/dev-server-child.ts"
        ],
        rules: { "no-console": "off" }
      }
    ]
  }),
  fmt,
  // ── Tasks (Vite Task) ───────────────────────────────────────────────
  run: {
    tasks: {
      build: { command: "vp pack", cache: true },
      dev: { command: "vp pack --watch", cache: false }
    }
  },
  // ── Builds (tsdown) ─────────────────────────────────────────────────
  pack: {
    entry: [
      "src/index.ts",
      "src/cli.ts",
      "src/msw.ts",
      "src/playwright.ts",
      "src/miniflare.ts",
      "src/wrangler.ts",
      "src/cf.ts",
      "src/register.ts",
      "src/vite.ts",
      "src/vitest.ts",
      "src/vitest-setup.ts",
      "src/intercept.ts",
      "src/oauth.ts",
      "src/atcute.ts",
      // Loaded by a Worker, in workerd: nothing of Node's.
      "src/worker.ts",
      // Not imported: started as a process of its own by the reference PDS engine.
      "src/reference-child.ts",
      // Nor this: started as a process of its own by the Vitest global setup.
      "src/dev-server-child.ts"
    ],
    clean: true,
    format: [`esm`],
    dts: true,
    outDir: `./dist`
  },
  // ── Testing (Vitest) ────────────────────────────────────────────────
  test: {
    name: manifest.name,
    include: ["**/*.{test,spec}.{ts,tsx}"],
    exclude: ["**/node_modules/**", "**/dist/**"],
    environment: "node",
    setupFiles: ["src/__tests__/setup.ts"],
    passWithNoTests: true
  }
});
