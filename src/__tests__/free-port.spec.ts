import { describe, expect, it } from "vite-plus/test";
import { portsFrom } from "../engines/reference";

// A sandbox starts several things at once, and each asks for a free port before it binds one. The system may name the same port to two that ask in turn, since the first has closed its probe by then, and whichever binds second fails to start: seen in CI as "Address already in use" for a group host started beside its console.
describe("free ports for what a sandbox starts", () => {
  it("never hands out the same port twice while the first to ask may not have bound it yet", async () => {
    const named = [41_121, 41_121, 41_121, 41_122];
    const freePort = portsFrom(async () => named.shift() ?? 0);

    await expect(freePort()).resolves.toBe(41_121);
    await expect(freePort()).resolves.toBe(41_122);
  });
});
