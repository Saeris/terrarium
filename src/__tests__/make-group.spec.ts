import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTerrarium, type Terrarium } from "../terrarium";
import { PROCESS_HOOK_MS } from "./hooks";

/**
 * A group is made at its host first, and nothing in the sandbox can unmake it there: what's wrong with what was asked has to be said before the host is asked for anything, or the name is lost for as long as the sandbox's data lasts, and asking again, with the mistake put right, is refused.
 */
describe("making a group", () => {
  let terrarium: Terrarium;

  /** The handles a host has been asked to make a group at. */
  const madeAt = async (host: string): Promise<unknown> =>
    (await terrarium.fetch(`https://${host}.terrarium.test/made`)).json();

  beforeAll(async () => {
    const command = [
      process.execPath,
      fileURLToPath(
        new URL("./fixtures/group-host/makes-groups.js", import.meta.url)
      )
    ];

    terrarium = await createTerrarium({
      groupHost: [{ command }, { name: "guilds", command }]
    });
    await terrarium.createAccount({ name: "alice" });
    await terrarium.createAccount({ name: "bob" });
  }, PROCESS_HOOK_MS * 2);

  afterAll(async () => {
    await terrarium?.dispose();
  }, PROCESS_HOOK_MS);

  // A group is found by its name alone, by `group("club")` and everything else that takes one: of two, whichever came first answers for both.
  it("gives a name to one group, whichever host each is asked for on, though both are asked for at once", async () => {
    const asked = await Promise.allSettled([
      terrarium.createGroup({ name: "club", founder: "alice" }),
      terrarium.createGroup({ name: "club", founder: "alice", host: "guilds" })
    ]);

    expect(asked).toMatchObject([
      { status: "fulfilled" },
      {
        status: "rejected",
        reason: { message: "There's already a group called club." }
      }
    ]);
    expect(terrarium.groups().map(({ name }) => name)).toEqual(["club"]);
    await expect(madeAt("guilds")).resolves.toEqual([]);
  });

  it("asks the host for nothing when a member isn't one of the sandbox's accounts, so it can be asked for again", async () => {
    const crew = { name: "crew", founder: "alice" };

    await expect(
      terrarium.createGroup({ ...crew, members: { bob: [], bbo: [] } })
    ).rejects.toThrow("There's no account called bbo.");
    expect(terrarium.group("crew")).toBeUndefined();
    await expect(madeAt("groups")).resolves.not.toContain("crew.groups.test");

    await expect(
      terrarium.createGroup({ ...crew, members: { bob: [] } })
    ).resolves.toMatchObject({ handle: "crew.groups.test" });
  });
});
