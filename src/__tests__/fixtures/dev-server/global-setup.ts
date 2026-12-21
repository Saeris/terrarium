import { writeFile } from "node:fs/promises";
import { globalSetup } from "../../../vitest-setup";

const port = process.env["FIXTURE_PORT"] ?? "";

/** What a project's global setup file is. `ready` leaves what the app answered for the spec to find, which says it ran before the tests, and once. */
// oxlint-disable-next-line import/no-default-export -- Vitest calls a global setup file's default export.
export default globalSetup({
  env: { FIXTURE_SAID: "for the dev server" },
  fresh: [`node_modules/.terrarium-${port}`],
  ready: async ({ url }) => {
    if (process.env["FIXTURE_FAILS"] === "ready") {
      throw new Error("the app never caught up");
    }

    const { status } = await fetch(`${url}/note`);

    await writeFile(`node_modules/.ready-${port}`, String(status));
  }
});
