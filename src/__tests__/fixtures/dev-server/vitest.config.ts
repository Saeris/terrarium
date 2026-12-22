import { defineConfig } from "vitest/config";

export default defineConfig({
  // Vitest's own, apart from the dev server's.
  cacheDir: "node_modules/.vitest",
  test: { include: ["*.fixture.ts"], globalSetup: ["global-setup.ts"] }
});
