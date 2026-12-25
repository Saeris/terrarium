import dns from "node:dns";
import { createServer, type Server } from "node:http";
import { Socket, type AddressInfo } from "node:net";
import {
  connect as tlsConnect,
  createSecureContext,
  createServer as createTlsServer,
  TLSSocket
} from "node:tls";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { intercept, type Interception } from "../intercept";
import { serve } from "../serve";
import { freePorts } from "./ports";

/**
 * A dev server on a laptop reaches a sandbox on another machine, which can stop, restart or drop a connection while the dev server runs. When a forwarded request can't get there, the process has to be told where it was going and why it failed: "fetch failed" says neither. A PDS in the sandbox making the request, such as the reference PDS writing to the PLC directory, passes an XRPC error's message on, so the answer is one.
 */

/** What a sandbox that isn't listening on any port but its control API's says of itself. */
const HEALTH = {
  plc: "https://plc.directory",
  jetstream: "wss://jetstream2.us-east.bsky.network/subscribe",
  accounts: 0
};

describe("a request the sandbox never answers", () => {
  let sandbox: Server;
  let control: string;
  let interception: Interception;

  beforeAll(async () => {
    // A sandbox that says it's there, then drops every request it's forwarded, as one going away does.
    sandbox = createServer((incoming, outgoing) => {
      if (incoming.url === "/health") {
        outgoing.writeHead(200, { "content-type": "application/json" });
        outgoing.end(JSON.stringify(HEALTH));

        return;
      }

      incoming.socket.destroy();
    });
    await new Promise<void>((resolve) => {
      sandbox.listen(0, "127.0.0.1", resolve);
    });
    control = `http://127.0.0.1:${String((sandbox.address() as AddressInfo).port)}`;
    interception = await intercept({ control, unowned: "refuse" });
  });

  afterAll(async () => {
    interception.close();
    await new Promise((resolve) => {
      sandbox.close(resolve);
    });
  });

  it("answers as an XRPC error that says which sandbox, for what, and why", async () => {
    const answer = await fetch("https://plc.directory/did:plc:nobody", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}"
    });

    expect(answer.status).toBe(502);
    await expect(answer.json()).resolves.toEqual({
      error: "UpstreamFailure",
      message: expect.stringMatching(
        new RegExp(
          `^Terrarium couldn't reach the sandbox at ${control} for https://plc\\.directory/did:plc:nobody \\(.+\\)\\.$`,
          "u"
        )
      )
    });
  });
});

/** Which sandbox answers this process at one of the network's addresses. */
const answers = async (): Promise<string> =>
  (await fetch("https://plc.directory/")).text();

describe("a process pointed at a second sandbox", () => {
  // A second interception leaves the first in place, so one for another sandbox would send that test's requests to the first, and pass or fail on what's in the wrong one.
  it("is refused while it's pointed at the first, and let once it isn't", async () => {
    await using sandboxes = new AsyncDisposableStack();
    const sandbox = async (name: string): Promise<string> =>
      sandboxes.use(
        await serve(
          async (request) =>
            new URL(request.url).pathname === "/health"
              ? Response.json(HEALTH)
              : new Response(name),
          { host: "127.0.0.1", port: await freePorts() }
        )
      ).url;
    const [one, two] = [await sandbox("one"), await sandbox("two")];

    {
      // oxlint-disable-next-line eslint/no-unused-vars -- held for its scope, which is what `using` is for.
      using _first = await intercept({ control: one });

      await expect(intercept({ control: two })).rejects.toThrow(
        `already pointed at the sandbox at ${one}/`
      );
      // The same sandbox again is no conflict, as when a setup file runs for each test file in one process, and letting that go leaves the first in place.
      (await intercept({ control: `${one}/` })).close();
      await expect(answers()).resolves.toBe("one");
    }

    // oxlint-disable-next-line eslint/no-unused-vars -- held for its scope, which is what `using` is for.
    using _second = await intercept({ control: two });

    await expect(answers()).resolves.toBe("two");
  });
});

/** What a request the sandbox doesn't own comes to: refused, or let out to the network, where a `.invalid` name is nobody's. */
const outside = async (): Promise<"refused" | "let out"> => {
  try {
    const { status } = await fetch("http://nobody.invalid/");

    return status === 502 ? "refused" : "let out";
  } catch {
    return "let out";
  }
};

/**
 * A suite's setup file asks for `refuse` so a test that would leave the sandbox fails. `terrarium run "vp test"` has pointed the process at the sandbox before that, letting everything else out, so whether the suite is kept in can't depend on who asked first, or who lets go first.
 */
describe("a process whose callers ask for different things", () => {
  let sandbox: Server;
  let control: string;
  /** Whether the sandbox keeps whoever asks after its health waiting, and so an interception going in, and what lets each go. */
  let holding = false;
  const waiting: (() => void)[] = [];

  beforeAll(async () => {
    sandbox = createServer((incoming, outgoing) => {
      const answer = (): void => {
        outgoing.end(
          incoming.url === "/health" ? JSON.stringify(HEALTH) : "the sandbox"
        );
      };

      if (holding) {
        waiting.push(answer);
      } else {
        answer();
      }
    });
    await new Promise<void>((resolve) => {
      sandbox.listen(0, "127.0.0.1", resolve);
    });
    control = `http://127.0.0.1:${String((sandbox.address() as AddressInfo).port)}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => {
      sandbox.close(resolve);
    });
  });

  it("refuses what the sandbox doesn't own, for all of them, from when one asks until every one that did has let go", async () => {
    // oxlint-disable-next-line eslint/no-unused-vars -- held for its scope, which is what `using` is for.
    using _network = await intercept({ control, unowned: "network" });

    await expect(outside()).resolves.toBe("let out");

    const one = await intercept({ control, unowned: "refuse" });
    const two = await intercept({ control, unowned: "refuse" });

    await expect(outside()).resolves.toBe("refused");

    // Its TXT lookups too, which Mock Service Worker has no part in.
    const said = vi.spyOn(console, "error").mockReturnValue(undefined);

    try {
      await expect(
        dns.promises.resolveTxt("nobody.invalid")
      ).rejects.toMatchObject({ code: "EREFUSED" });
      expect(said).toHaveBeenCalledWith(
        expect.stringContaining("refused a DNS lookup of nobody.invalid")
      );
    } finally {
      said.mockRestore();
    }

    one.close();
    // Letting go twice doesn't let go for another.
    one.close();
    await expect(outside()).resolves.toBe("refused");
    two.close();
    await expect(outside()).resolves.toBe("let out");
    await expect(answers()).resolves.toBe("the sandbox");
  });

  it("goes on refusing when whoever asked first, for the network, lets go", async () => {
    const first = await intercept({ control, unowned: "network" });

    {
      // oxlint-disable-next-line eslint/no-unused-vars -- held for its scope, which is what `using` is for.
      using _refusing = await intercept({ control, unowned: "refuse" });

      first.close();
      await expect(outside()).resolves.toBe("refused");
      await expect(answers()).resolves.toBe("the sandbox");
    }

    await expect(outside()).resolves.toBe("let out");
  });

  it("refuses by the time a caller that asked for it is told it's in place, though another's is still going in", async () => {
    holding = true;

    const first = intercept({ control, unowned: "network" });
    const second = intercept({ control, unowned: "refuse" });

    await expect.poll(() => waiting.length).toBe(1);
    // A second call that waits for nothing has come back by now.
    await expect(
      Promise.race([second, Promise.resolve("still going in")])
    ).resolves.toBe("still going in");
    holding = false;
    waiting[0]?.();

    // oxlint-disable-next-line eslint/no-unused-vars -- held for its scope, which is what `using` is for.
    using _first = await first;
    // oxlint-disable-next-line eslint/no-unused-vars -- held for its scope, which is what `using` is for.
    using _second = await second;

    await expect(outside()).resolves.toBe("refused");
  });

  // The preload `terrarium run` brings can be of another version than the project's own.
  it("won't say it refuses when an older version of Terrarium holds the process, which can't be made to", async () => {
    const active = Symbol.for("@saeris/terrarium/intercept");

    Reflect.set(globalThis, active, new URL(control).href);

    try {
      await expect(intercept({ control, unowned: "refuse" })).rejects.toThrow(
        "older version of Terrarium"
      );
      (await intercept({ control })).close();
    } finally {
      Reflect.deleteProperty(globalThis, active);
    }
  });
});

describe("an interception closed twice", () => {
  // `close()` in a test's cleanup and the end of a `using` scope can both reach one interception. Closing it again mustn't undo an interception made since, or the process's handle lookups leave the sandbox under that one's feet.
  it("leaves the interception made since in place", async () => {
    // A sandbox that answers every DNS-over-HTTPS lookup with alice's DID.
    const sandbox = createServer((incoming, outgoing) => {
      outgoing.writeHead(200, { "content-type": "application/json" });
      outgoing.end(
        incoming.url === "/health"
          ? JSON.stringify(HEALTH)
          : JSON.stringify({ Answer: [{ data: '"did=did:plc:alice"' }] })
      );
    });

    await new Promise<void>((resolve) => {
      sandbox.listen(0, "127.0.0.1", resolve);
    });

    const control = `http://127.0.0.1:${String((sandbox.address() as AddressInfo).port)}`;

    try {
      const first = await intercept({ control, unowned: "refuse" });

      first.close();

      // oxlint-disable-next-line eslint/no-unused-vars -- held for its scope, which is what `using` is for.
      using _second = await intercept({ control, unowned: "refuse" });

      first.close();

      await expect(
        dns.promises.resolveTxt("_atproto.alice.test")
      ).resolves.toEqual([["did=did:plc:alice"]]);
    } finally {
      await new Promise((resolve) => {
        sandbox.close(resolve);
      });
    }
  });
});

/** A TLS connection in this thread, its server and its client both here, so an OpenSSL error left on the thread is taken by one of them as its own, as the proxy for browsers' connections take one. Made before anything is left there, since making one clears what's there. With a key both know rather than a certificate, which TLS 1.2 allows. */
const tlsConnection = async (): Promise<{
  /** Whether it can say something and hear it back with neither end taking an error. */
  talks: () => Promise<boolean>;
  close: () => void;
}> => {
  const options = {
    ciphers: "PSK-AES128-GCM-SHA256",
    maxVersion: "TLSv1.2"
  } as const;
  const psk = Buffer.from("terrarium");
  let failed = false;
  const fail = (): void => {
    failed = true;
  };
  const server = createTlsServer(
    { ...options, pskCallback: () => psk },
    (socket) => {
      socket.on("error", fail);
      socket.pipe(socket);
    }
  );

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });

  const client = tlsConnect({
    ...options,
    host: "127.0.0.1",
    port: (server.address() as AddressInfo).port,
    pskCallback: () => ({ psk, identity: "terrarium" }),
    checkServerIdentity: () => undefined
  });

  client.on("error", fail);
  await new Promise((resolve) => {
    client.once("secureConnect", resolve);
  });

  return {
    talks: async () => {
      client.write("hello");
      await new Promise((resolve) => {
        client.once("data", resolve);
        client.once("close", resolve);
      });
      // Until the read that brought the echo in is over: an error it takes is told only then.
      await new Promise(setImmediate);

      return !failed && !client.destroyed;
    },
    close: () => {
      client.destroy();
      server.close();
    }
  };
};

/** Requests to the sandbox's PLC directory, all at once, each of them answered. */
const requests = async (count: number): Promise<void> => {
  await Promise.all(
    Array.from({ length: count }, async () => {
      const answer = await fetch("https://plc.directory/_health");

      expect(answer.status).toBe(200);
      await answer.text();
    })
  );
};

describe("a process whose fetch goes to the sandbox", () => {
  let sandbox: Server;
  let interception: Interception;
  /** Connections made before the interception, which would otherwise intercept their clients too. */
  let probe: Awaited<ReturnType<typeof tlsConnection>>;
  let connection: Awaited<ReturnType<typeof tlsConnection>>;
  /** Whether the sandbox keeps what it's forwarded waiting, and the answers it's keeping. */
  let holding = false;
  const held: (() => void)[] = [];

  beforeAll(async () => {
    probe = await tlsConnection();
    connection = await tlsConnection();
    // A sandbox that answers everything it's forwarded, or keeps it waiting when told to.
    sandbox = createServer((_, outgoing) => {
      const answer = (): void => {
        outgoing.writeHead(200, { "content-type": "application/json" });
        outgoing.end(JSON.stringify(HEALTH));
      };

      if (holding) {
        held.push(answer);
      } else {
        answer();
      }
    });
    await new Promise<void>((resolve) => {
      sandbox.listen(0, "127.0.0.1", resolve);
    });
    interception = await intercept({
      control: `http://127.0.0.1:${String((sandbox.address() as AddressInfo).port)}`,
      unowned: "refuse"
    });
  });

  afterAll(async () => {
    probe.close();
    connection.close();
    interception.close();
    await new Promise((resolve) => {
      sandbox.close(resolve);
    });
  });

  // Mock Service Worker makes up a TLS session (the bytes `mocked session`) for each connection of `fetch` it answers, and `fetch` keeps it to offer back on its next connection to that host. Some Nodes leave OpenSSL's errors on the thread when given a session they can't read, there until that connection is answered, and a TLS connection in the thread that reads meanwhile takes them as its own: in a Vite dev server, that's the proxy for browsers, which ends the connection a browser's request came in on.
  it("leaves nothing behind on this thread's OpenSSL for another TLS connection to take, however many requests it makes to one host", async ({
    skip
  }) => {
    // Whether this Node leaves anything behind for a session it can't read: a connection takes it.
    new TLSSocket(new Socket(), {
      session: Buffer.from("mocked session")
    }).destroy();

    const leaks = !(await probe.talks());

    // A session leaves more than one error, and a connection takes one: making a secure context clears the rest.
    createSecureContext();

    // At once, so `fetch` opens a connection for each and keeps a session for the host.
    await requests(10);
    // Twice as many, kept waiting at the sandbox: half go on the connections `fetch` has, and half on new ones, each offered the session it kept.
    holding = true;

    const waiting = requests(20);

    try {
      await expect.poll(() => held.length).toBe(20);
      await expect(connection.talks()).resolves.toBe(true);
    } finally {
      holding = false;

      for (const answer of held.splice(0)) {
        answer();
      }

      await waiting;
    }

    skip(
      !leaks,
      "this Node leaves no OpenSSL error behind for a session it can't read"
    );
  });
});
