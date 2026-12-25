import { existsSync } from "node:fs";
import { defineConfig } from "vite";
import { terrarium } from "../../../vite";

/**
 * A project's config, as `terrarium run` reads it, with what goes wrong in one when the spec asks for it: something it loads keeps the process open (`FIXTURE_LINGERS`), throws once a file is there (`FIXTURE_THROWS`), or has the sandbox never finish closing (`FIXTURE_NEVER_CLOSES`).
 */

const {
  FIXTURE_PORT,
  FIXTURE_UNPLACED,
  FIXTURE_ACCOUNT,
  FIXTURE_LINGERS,
  FIXTURE_THROWS,
  FIXTURE_NEVER_CLOSES
} = process.env;
const port = Number(FIXTURE_PORT);

if (FIXTURE_LINGERS !== undefined) {
  setInterval(() => undefined, 1000);
}

if (FIXTURE_THROWS !== undefined) {
  const watching = setInterval(() => {
    if (existsSync(FIXTURE_THROWS)) {
      clearInterval(watching);
      throw new Error("something in the sandbox fell over");
    }
  }, 50);
}

if (FIXTURE_NEVER_CLOSES !== undefined) {
  // oxlint-disable-next-line eslint/no-extend-native -- what `startServer` closes everything with, in a process that runs this and nothing else.
  Object.defineProperty(AsyncDisposableStack.prototype, "disposeAsync", {
    value: async () => Promise.withResolvers<never>().promise
  });
}

export default defineConfig({
  plugins: [
    terrarium({
      // As most projects' are, with no ports in it.
      ...(FIXTURE_UNPLACED === undefined && {
        port,
        ports: {
          plc: port + 2,
          jetstream: port + 4,
          proxy: port + 6,
          pds: port + 20
        }
      }),
      ...(FIXTURE_ACCOUNT !== undefined && {
        accounts: { [FIXTURE_ACCOUNT]: {} }
      })
    })
  ]
});
