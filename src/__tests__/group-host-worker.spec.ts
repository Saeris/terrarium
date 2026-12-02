import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createTerrarium, type Terrarium } from "../terrarium";

/**
 * A group host that's a Worker, as Terrarium runs one: from its bundle and bindings, under Miniflare. A Worker standing in for a real host (`fixtures/group-host`) says what it was given, so what Terrarium promises any Worker host is held here, where CI runs, and not only where a real one is built (`groups.spec.ts`, with `TERRARIUM_GROUP_WORKER`).
 */

const worker = {
  script: fileURLToPath(
    new URL("./fixtures/group-host/index.js", import.meta.url)
  ),
  compatibilityDate: "2026-09-01",
  durableObjects: { COUNT: "Count" },
  r2Buckets: ["FILES"],
  secrets: ["KEY"]
};

interface Given {
  readonly host: string;
  readonly publicUrl: string;
  readonly handleDomain: string;
  readonly consoleUrl: string;
  readonly key: string;
}

const ask = async (terrarium: Terrarium, url: string): Promise<string> =>
  (await terrarium.fetch(new Request(url))).text();

describe("a group host that's a Worker", () => {
  let dir: string;
  let terrarium: Terrarium;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "terrarium-worker-host-"));
    terrarium = await createTerrarium({ dir, groupHost: { worker } });
  }, 120_000);

  afterAll(async () => {
    await terrarium?.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  // A host learns where it is, and where its groups' handles and its console are, from the reference host's settings: a Worker has no other way to.
  it("is given the reference host's settings, and its secrets as private keys", async () => {
    const given = JSON.parse(
      await ask(terrarium, "https://groups.terrarium.test/")
    ) as Given;

    expect(given).toEqual({
      host: "groups.terrarium.test",
      publicUrl: "https://groups.terrarium.test",
      handleDomain: ".groups.test",
      consoleUrl: "https://groups.internal",
      key: expect.stringMatching(/^[\da-f]{64}$/u)
    });
    expect(terrarium.groupHost).toBe("https://groups.terrarium.test");
  });

  // A group's handle is answered by its host at the handle's own address, for every group it makes, which the sandbox can't know in advance.
  it("answers at every name under the groups' handle domain, as the host it was asked at", async () => {
    const given = JSON.parse(
      await ask(terrarium, "https://any-group.groups.test/")
    ) as Given;

    expect(given.host).toBe("any-group.groups.test");
  });

  it("has its R2 buckets", async () => {
    await expect(
      ask(terrarium, "https://groups.terrarium.test/blob")
    ).resolves.toBe("a file");
  });

  // Its requests reach the sandbox and nothing else, as the reference host's do through its proxy.
  it("is refused anything outside the sandbox", async () => {
    await expect(
      ask(terrarium, "https://groups.terrarium.test/outside")
    ).resolves.toBe("502");
  });

  // A host signs its groups' PLC operations and its own DID document with its keys: new ones after a restart would leave it unable to update the groups it made, which the PLC directory still holds.
  it("keeps its secrets and its Durable Objects' storage across a restart from the state directory", async () => {
    const { key } = JSON.parse(
      await ask(terrarium, "https://groups.terrarium.test/")
    ) as Given;

    await expect(
      ask(terrarium, "https://groups.terrarium.test/count")
    ).resolves.toBe("1");
    await terrarium.dispose();
    terrarium = await createTerrarium({ dir, groupHost: { worker } });

    const again = JSON.parse(
      await ask(terrarium, "https://groups.terrarium.test/")
    ) as Given;

    expect(again.key).toBe(key);
    await expect(
      ask(terrarium, "https://groups.terrarium.test/count")
    ).resolves.toBe("2");
  }, 120_000);
});
