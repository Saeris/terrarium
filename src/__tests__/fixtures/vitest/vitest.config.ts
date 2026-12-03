import { defineConfig } from "vitest/config";

// The suite `vitest.spec.ts` runs in a Vitest of its own, to see what a failing test's reporters print.
export default defineConfig({
  test: {
    include: ["evidence.fixture.ts"],
    setupFiles: ["./setup.ts"]
  }
});
