import { createServer, type IncomingMessage } from "node:http";
import { createServer as listenOn } from "node:net";
import type { RequestOptions } from "node:https";
import type { AddressInfo } from "node:net";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from "vite-plus/test";
import { answers, resolves } from "../resolving";
import type { Awaiting } from "../transport";
import { standIn } from "./tunnel";

const dns = vi.hoisted(() => ({
  servers: [] as string[],
  asked: [] as string[],
  /** How many times the name is asked for before it's there. */
  after: 0,
  /** What it's answered with until then, as Node's codes name it, and whether this machine's resolver is kept from saying who to ask. */
  code: "ENOTFOUND",
  cutOff: false
}));

/** Time that passes only as it's waited for. */
const time = vi.hoisted(() => ({ waits: [] as number[] }));

const edge = vi.hoisted(() => ({
  port: 0,
  /** Whether its certificate is taken for one that's trusted. */
  trusted: true,
  asked: [] as { host: unknown; servername: unknown; agent: unknown }[]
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

      if (dns.asked.length <= dns.after) {
        throw Object.assign(
          new Error(`${this.constructor.name} has no such name yet.`),
          { code: dns.code }
        );
      }

      return ["192.0.2.1"];
    }
  }

  return {
    ...real,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only as much of one as is asked of it here.
    Resolver: Resolver as unknown as typeof real.Resolver,
    resolveNs: vi.fn<typeof real.resolveNs>(async () => {
      if (dns.cutOff) {
        throw Object.assign(new Error("Nobody answers."), {
          code: "ETIMEOUT"
        });
      }

      return ["ns.example"];
    }),
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above.
    resolve4: (async (hostname: string) => {
      if (hostname !== "ns.example") {
        throw new Error(`This machine's resolver was asked for ${hostname}.`);
      }

      return ["192.0.2.53"];
    }) as typeof real.resolve4
  };
});

vi.mock(import("node:timers/promises"), async (original) => ({
  ...(await original()),
  setTimeout: async <T>(
    ms = 0,
    value?: T,
    { signal }: { signal?: AbortSignal | undefined } = {}
  ): Promise<T> => {
    signal?.throwIfAborted();
    time.waits.push(ms);

    // Longer than anything here is waited for: a test that would go on for good fails instead.
    if (time.waits.length > 1000) {
      throw new Error("Waited for good.");
    }

    vi.setSystemTime(Date.now() + ms);

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as Node's is typed.
    return value as T;
  }
}));

/** A stand-in for the edge is on this machine, at a port of its own, with a certificate nothing trusts. */
vi.mock(import("node:https"), async (original) => {
  const real = await original();

  return {
    ...real,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only as it's called here.
    request: ((
      options: RequestOptions,
      heard: (response: IncomingMessage) => void
    ) => {
      edge.asked.push({
        host: options.host,
        servername: options.servername,
        agent: options.agent
      });

      return real.request(
        {
          ...options,
          host: "127.0.0.1",
          port: edge.port,
          rejectUnauthorized: !edge.trusted
        },
        heard
      );
    }) as typeof real.request
  };
});

const NAME = "quiet-river.trycloudflare.com";

const never = new AbortController().signal;

/** For tests that aren't about what an address is waiting on. */
const ignored = (): void => undefined;

/** What's told of while `work` goes on, each time it changes, until `last` is, which ends it: nothing else would. */
const stepsUntil = async (
  last: Awaiting,
  work: (signal: AbortSignal, on: (what: Awaiting) => void) => Promise<unknown>
): Promise<Awaiting[]> => {
  const steps: Awaiting[] = [];
  const over = new AbortController();

  await expect(
    work(over.signal, (what) => {
      if (steps.at(-1) !== what) {
        steps.push(what);
      }

      if (what === last) {
        over.abort();
      }
    })
  ).rejects.toThrow("aborted");

  return steps;
};

/**
 * A link given out before its name can be looked up shows whoever opens it that there's no such place, and has their resolver remember so; one given out while Cloudflare's edge still answers with errors of its own shows them those. So both are waited for, however long they take, and it's the domain's own nameservers that are asked, and the addresses they give, since asking this machine's resolver too soon would do just that to the developer.
 */
describe("whether an address given out a moment ago works", () => {
  beforeEach(() => {
    dns.asked = [];
    dns.after = 0;
    dns.code = "ENOTFOUND";
    dns.cutOff = false;
    edge.trusted = true;
    time.waits = [];
    edge.asked = [];
    vi.useFakeTimers({ toFake: ["Date"], now: 0 });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("asks the domain's own nameservers for its name until they have it, a quarter of an hour on if need be, and less often after a while", async () => {
    dns.after = 400;

    await expect(resolves(NAME, never, ignored)).resolves.toEqual([
      "192.0.2.1"
    ]);
    expect(dns.servers).toEqual(["192.0.2.53"]);
    expect(new Set(dns.asked)).toEqual(new Set([NAME]));
    expect(Date.now()).toBeGreaterThan(15 * 60 * 1000);
    expect(time.waits.slice(0, 60)).toEqual(
      Array.from({ length: 60 }, () => 500)
    );
    expect(new Set(time.waits.slice(60))).toEqual(new Set([3000]));
  });

  it("stops asking once nobody wants to know", async () => {
    dns.after = Infinity;

    await expect(resolves(NAME, AbortSignal.abort(), ignored)).rejects.toThrow(
      "aborted"
    );
    expect(dns.asked).toEqual([]);
    await expect(
      answers(NAME, ["192.0.2.1"], AbortSignal.abort(), ignored)
    ).rejects.toThrow("aborted");
  });

  // The edge goes from one to the other and back for up to half a minute.
  it("waits until the edge has answered with something other than its own errors five times running, at the addresses it was given and nowhere else", async () => {
    // What the edge says for a tunnel it doesn't have, and for one it can't reach; and what the gate says to anyone uninvited, by the tunnel.
    const said = [530, 403, 403, 502, 403, 403, 403, 403, 530];
    const names: (string | undefined)[] = [];
    const behind = createServer((request, response) => {
      response.writeHead(said[names.length] ?? 403).end();
      names.push(request.headers.host);
    });

    await new Promise<void>((resolve) => {
      behind.listen(0, "127.0.0.1", resolve);
    });

    await using stand = await standIn(
      () => (behind.address() as AddressInfo).port,
      "trycloudflare.com"
    );

    edge.port = stand.port;

    try {
      await answers(NAME, ["192.0.2.1", "192.0.2.2"], never, ignored);
    } finally {
      behind.closeAllConnections();
      behind.close();
    }

    expect(names).toEqual(Array.from({ length: said.length + 5 }, () => NAME));
    // Each at one of the edge's addresses by turns, by a connection of its own, with the name only for the edge to know the tunnel by.
    expect(edge.asked).toEqual(
      names.map((_, at) => ({
        host: at % 2 === 0 ? "192.0.2.1" : "192.0.2.2",
        servername: NAME,
        agent: false
      }))
    );
    expect(dns.asked).toEqual([]);
    expect(new Set(time.waits)).toEqual(new Set([1000]));
  });

  // Whoever is told Cloudflare is slow waits; whoever's network is in the way would wait for good, and has something to do about it.
  it.each(["ENOTFOUND", "ENODATA"])(
    "says the name isn't published yet when its nameservers say so (%s), and never that they can't be asked",
    async (code) => {
      const steps = new Set<Awaiting>();

      dns.after = 400;
      dns.code = code;
      await resolves(NAME, never, (what) => {
        steps.add(what);
      });
      expect(steps).toEqual(new Set(["publishing"]));
    }
  );

  it.each<[string, () => void]>([
    [
      "every one of them times out",
      () => {
        dns.code = "ETIMEOUT";
      }
    ],
    [
      "something refuses in their place",
      () => {
        dns.code = "EREFUSED";
      }
    ],
    [
      "nothing says who they are",
      () => {
        dns.cutOff = true;
      }
    ]
  ])(
    "says the nameservers can't be asked when %s, once that's gone on for more than a moment",
    async (_, block) => {
      dns.after = Infinity;
      block();
      await expect(
        stepsUntil("unheard", async (signal, on) => resolves(NAME, signal, on))
      ).resolves.toEqual(["unheard"]);
      expect(Date.now()).toBeGreaterThanOrEqual(10_000);
      expect(Date.now()).toBeLessThan(20_000);
    }
  );

  it("goes back to waiting for the name once the nameservers can be asked again", async () => {
    const steps: Awaiting[] = [];

    dns.after = 40;
    dns.code = "ETIMEOUT";
    await resolves(NAME, never, (what) => {
      if (steps.at(-1) !== what) {
        steps.push(what);
      }

      dns.code = "ENOTFOUND";
    });
    expect(steps).toEqual(["unheard", "publishing"]);
  });

  it("says the edge doesn't answer yet while it answers with errors of its own, or nothing is there, however long, and never that it can't be trusted", async () => {
    await using stand = await standIn(() => undefined, "trycloudflare.com");
    const steps = new Set<Awaiting>();
    const over = new AbortController();

    edge.port = stand.port;
    await expect(
      answers(NAME, ["192.0.2.1"], over.signal, (what) => {
        steps.add(what);

        // Where nothing listens, from here on.
        if (edge.asked.length === 10) {
          edge.port = 1;
        } else if (edge.asked.length === 20) {
          over.abort();
        }
      })
    ).rejects.toThrow("aborted");
    expect(steps).toEqual(new Set(["answering"]));
  });

  it("says no secure connection can be made when what's there has a certificate nothing trusts, or hangs up on being asked for one, five times running", async () => {
    await using stand = await standIn(() => undefined, "trycloudflare.com");
    const hangsUp = listenOn((socket) => {
      socket.on("error", () => undefined);
      socket.once("data", () => {
        socket.destroy();
      });
    });

    await new Promise<void>((resolve) => {
      hangsUp.listen(0, "127.0.0.1", resolve);
    });
    edge.trusted = false;

    try {
      for (const port of [
        stand.port,
        (hangsUp.address() as AddressInfo).port
      ]) {
        edge.port = port;
        edge.asked = [];

        // oxlint-disable-next-line eslint/no-await-in-loop -- one after another.
        const steps = await stepsUntil("untrusted", async (signal, on) =>
          answers(NAME, ["192.0.2.1"], signal, on)
        );

        expect(steps).toEqual(["answering", "untrusted"]);
        expect(edge.asked).toHaveLength(5);
      }
    } finally {
      hangsUp.close();
    }
  });
});
