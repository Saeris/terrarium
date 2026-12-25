import { describe, expect, it } from "vite-plus/test";
import { onOwnPort, portsFrom } from "../free-port";

// A sandbox starts several things at once, and each asks for a free port before it binds one. The system may name the same port to two that ask in turn, since the first has closed its probe by then, and whichever binds second fails to start: seen in CI as "Address already in use" for a group host started beside its console.
describe("free ports for what a sandbox starts", () => {
  it("never hands out the same port twice while the first to ask may not have bound it yet", async () => {
    const named = [41_121, 41_121, 41_121, 41_122];
    const freePort = portsFrom(async () => named.shift() ?? 0);

    await expect(freePort()).resolves.toBe(41_121);
    await expect(freePort()).resolves.toBe(41_122);
  });
});

describe("starting something on a port of Terrarium's choosing", () => {
  // Started again for any failure, a program that's broken would be broken five times over, and what it did on the way done five times.
  it("tries another only when the port was taken", async () => {
    const tried: number[] = [];

    await expect(
      onOwnPort({
        choose: () => 41_121,
        async start(port) {
          tried.push(port);
          throw new Error("no database");
        }
      })
    ).rejects.toThrow("no database");
    expect(tried).toEqual([41_121]);
  });
});
