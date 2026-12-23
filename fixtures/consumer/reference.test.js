import { beforeAll, expect, it } from "vitest";
import { get, signedIn, STARTING, writeNote } from "./sandbox.js";

let rae;

// On Bluesky's own PDS, `@atproto/pds`, which stores its data with a native module (`better-sqlite3`).
beforeAll(async () => {
  rae = await signedIn("rae", "reference");
}, STARTING);

it("reads back a record it writes to the reference PDS", async () => {
  await writeNote(rae, "hello");

  const { records } = await get(
    `${rae.endpoint}/xrpc/com.atproto.repo.listRecords?repo=${rae.did}&collection=com.example.note`
  );

  expect(rae.engine).toBe("reference");
  expect(records.map(({ value }) => value.text)).toEqual(["hello"]);
});
