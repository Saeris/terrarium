import "@atcute/atproto";
import { Client, ok } from "@atcute/client";
import { isDid, type Nsid } from "@atcute/lexicons/syntax";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, describe, expect, inject, it } from "vitest";
import { sandboxAt } from "../../../atcute";
import { intercept } from "../../../intercept";

/**
 * A project's tests, run by `vitest-setup.spec.ts` in a Vitest of their own: what they find is what the global setup gave them.
 */

const NOTE: Nsid = "dev.terrarium.test.note";
const { url, control, app } = inject("terrarium");

const answers = async (): Promise<boolean> => {
  try {
    await fetch(url);

    return true;
  } catch {
    return false;
  }
};

describe("the project's tests", () => {
  // A dev server that falls over under them is theirs to see out: a run that ended meanwhile would tell it to stop.
  afterAll(async () => {
    if (process.env["FIXTURE_FAILS"] === "running") {
      while (await answers()) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each look waits for the one before it to have found it still there.
        await delay(50);
      }

      // And for the process running them to hear of it.
      await delay(500);
    }
  });

  // `VITEST` in the dev server's environment would keep the plugin out, and have a framework take itself to be under test.
  it("find the app at its own address, its server code in the sandbox", async () => {
    await expect((await fetch(`${url}/note`)).json()).resolves.toEqual({
      text: "from the config",
      vitest: null,
      said: "for the dev server"
    });
  });

  it("find the app inside the sandbox, as a PDS does", async () => {
    // oxlint-disable-next-line eslint/no-unused-vars -- held for its scope, which is what `using` is for.
    using _interception = await intercept({ control, unowned: "refuse" });

    expect(app).toBe("https://notes.internal");
    expect((await fetch(`${String(app)}/note`)).status).toBe(200);
  });

  it("write as an account and read as nobody, with nothing intercepted", async () => {
    const sandbox = sandboxAt(control);
    const alice = await sandbox.account("alice");
    const rpc = new Client({ handler: await alice.handler() });
    const anyone = new Client({ handler: sandbox.handler(alice) });

    if (!isDid(alice.did)) {
      throw new Error(`${alice.did} isn't a DID.`);
    }

    await ok(
      rpc.post("com.atproto.repo.putRecord", {
        input: {
          repo: alice.did,
          collection: NOTE,
          rkey: "written",
          record: { $type: NOTE, text: "by a test" }
        }
      })
    );

    await expect(
      ok(
        anyone.get("com.atproto.repo.getRecord", {
          params: { repo: alice.did, collection: NOTE, rkey: "written" }
        })
      )
    ).resolves.toMatchObject({ value: { text: "by a test" } });
  });
});
