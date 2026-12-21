import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { resolves } from "../resolving";

const dns = vi.hoisted(() => ({
  servers: [] as string[],
  asked: [] as string[],
  known: false
}));

vi.mock(import("node:dns/promises"), async (original) => {
  const real = await original();

  class Resolver {
    // oxlint-disable-next-line eslint/class-methods-use-this -- as Node's is.
    setServers(servers: readonly string[]): void {
      dns.servers = [...servers];
    }

    async resolve4(hostname: string): Promise<string[]> {
      dns.asked.push(hostname);

      if (!dns.known) {
        throw new Error(`${this.constructor.name} has no such name yet.`);
      }

      return ["192.0.2.1"];
    }
  }

  return {
    ...real,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only as much of one as is asked of it here.
    Resolver: Resolver as unknown as typeof real.Resolver,
    resolveNs: vi.fn<typeof real.resolveNs>(async () => ["ns.example"]),
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above.
    resolve4: (async (hostname: string) => {
      if (hostname !== "ns.example") {
        throw new Error(`This machine's resolver was asked for ${hostname}.`);
      }

      return ["192.0.2.53"];
    }) as typeof real.resolve4
  };
});

/**
 * A link given out before its name can be looked up shows whoever opens it that there's no such place, and has their resolver remember so. So a tunnel's name is waited for, and it's the domain's own nameservers that are asked, since asking this machine's resolver too soon would do just that to the developer.
 */
describe("whether a name given out a moment ago resolves", () => {
  beforeEach(() => {
    dns.asked = [];
    dns.known = false;
  });

  it("is asked of the domain's own nameservers, until it does", async () => {
    const waiting = resolves(
      "quiet-river.trycloudflare.com",
      new AbortController().signal
    );

    await vi.waitFor(() => {
      expect(dns.asked).toEqual(["quiet-river.trycloudflare.com"]);
    });
    dns.known = true;

    await expect(waiting).resolves.toBe(true);
    expect(dns.servers).toEqual(["192.0.2.53"]);
  });

  it("is no once it's taken too long, or nobody wants to know", async () => {
    const name = "quiet-river.trycloudflare.com";
    const unwanted = new AbortController();

    await expect(resolves(name, unwanted.signal, 50)).resolves.toBe(false);

    const waiting = resolves(name, unwanted.signal);

    unwanted.abort();
    await expect(waiting).resolves.toBe(false);
  });
});
