import { once } from "node:events";
import { beforeAll, expect, it } from "vitest";
import { get, signedIn, STARTING, writeNote } from "./sandbox.js";

let alice;

// One account for the file: starting one is most of what a sandbox costs.
beforeAll(async () => {
  alice = await signedIn("alice", "cirrus");
}, STARTING);

it("finds the account in the PLC directory", async () => {
  const { alsoKnownAs } = await get(`https://plc.directory/${alice.did}`);

  expect(alsoKnownAs).toContain(`at://${alice.handle}`);
});

it("sees a record it writes on Jetstream", async () => {
  const jetstream = new WebSocket(
    `wss://jetstream2.us-east.bsky.network/subscribe?wantedDids=${alice.did}&wantedCollections=com.example.note`
  );

  await once(jetstream, "open");

  const heard = once(jetstream, "message");

  await writeNote(alice, "hello");

  const [{ data }] = await heard;

  expect(JSON.parse(data)).toMatchObject({
    did: alice.did,
    commit: { operation: "create", record: { text: "hello" } }
  });
  jetstream.close();
});
