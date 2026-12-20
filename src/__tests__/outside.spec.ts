import { createHash } from "node:crypto";
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse
} from "node:http";
import type { AddressInfo } from "node:net";
import { buffer } from "node:stream/consumers";
import { runInNewContext } from "node:vm";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vite-plus/test";
import {
  door,
  doorstep,
  faceSets,
  outward,
  type DoorOptions,
  type FaceSets
} from "../outside";
import { anyone, standIn, tunnels, type Tunnels } from "./tunnel";

/**
 * The door lets a browser outside the sandbox sign in at the dev server's own address. Where a redirect sends the browser it translates as the redirect leaves; where a page's own script sends it, it can only translate in the page, so it puts a script of its own in each HTML page it passes. That script must be there before the page's own scripts run, must be let run by the page's Content-Security-Policy, and must leave alone everything that isn't a navigation to the sandbox. Whatever isn't an HTML page has to leave the door exactly as it came, since the door stands in front of everything a dev server serves.
 */

type Handler = (request: IncomingMessage, response: ServerResponse) => void;

interface Answer {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}

const APP = "web.internal";

/** A server on the loopback, answering with `handler`, for as long as `use` runs, and made ready first by `prepare`. */
const serving = async <T>(
  handler: Handler,
  use: (port: number) => Promise<T>,
  prepare?: (server: Server) => void
): Promise<T> => {
  const server = createServer(handler);

  prepare?.(server);

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });

  try {
    return await use((server.address() as AddressInfo).port);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => {
      server.close(resolve);
    });
  }
};

/** What a browser gets when it asks for `path` at `host` on `port`, sending `body`. */
const ask = async (
  port: number,
  host: string,
  {
    path = "/",
    method = "GET",
    headers = {},
    body
  }: {
    path?: string;
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {}
): Promise<Answer> =>
  new Promise((resolve, reject) => {
    httpRequest(
      { host: "127.0.0.1", port, path, method, headers: { ...headers, host } },
      (response) => {
        const chunks: Buffer[] = [];

        response.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks)
          });
        });
      }
    )
      .on("error", reject)
      .end(body);
  });

/** A dev server behind the door, as the app at web.internal, whose own responses `app` writes, with a sandbox's control API at `control`. */
const devServer = async <T>(
  app: Handler,
  use: (port: number) => Promise<T>,
  control = "http://127.0.0.1:9"
): Promise<T> => {
  let listening = 0;

  return serving(
    (request, response) => {
      door({ control, app: APP, port: () => listening, faces: faceSets() })(
        request,
        response,
        () => {
          app(request, response);
        }
      );
    },
    async (port) => {
      listening = port;

      return use(port);
    }
  );
};

/** The door's script, as it put it in a page, if it did. */
const scriptIn = (page: Buffer | string): string | undefined =>
  /<script>(?<script>\(\(\) => \{\n {2}const tlds[\s\S]*?\}\)\(\);)<\/script>/u.exec(
    String(page)
  )?.groups?.["script"];

/** The page as it is with the door's script in it, before the end of its head. */
const steered = (page: string, script: string): string =>
  page.replace("</head>", `<script>${script}</script></head>`);

const PAGE =
  "<!doctype html><html><head><title>Example</title></head><body><p>An example</p></body></html>";

/** The script, as the door gives it to a page: there, or what's said of it below says nothing. */
const scriptOf = async (): Promise<{ script: string; port: number }> =>
  devServer(
    (_, response) => {
      response.writeHead(200, { "content-type": "text/html" }).end(PAGE);
    },
    async (port) => {
      const script = scriptIn(
        (await ask(port, `localhost:${String(port)}`)).body
      );

      if (script === undefined) {
        throw new Error("The door gave the page no script.");
      }

      return { script, port };
    }
  );

interface Navigated {
  readonly prevented: boolean;
  readonly went: [string, string] | undefined;
}

/** Run the door's script as a page would, with a browser's `navigation` if it has one, and send the page to `url` as `navigationType` does. */
const navigate = (
  script: string,
  url: string,
  event: {
    navigationType?: string;
    cancelable?: boolean;
    formData?: unknown;
  } = {},
  hasNavigation = true
): Navigated => {
  let listener: ((event: unknown) => void) | undefined;
  let prevented = false;
  let went: [string, string] | undefined;

  runInNewContext(script, {
    URL,
    ...(hasNavigation && {
      navigation: {
        addEventListener: (type: string, listen: (event: unknown) => void) => {
          if (type === "navigate") {
            listener = listen;
          }
        }
      }
    }),
    location: {
      assign: (to: string) => {
        went = ["assign", to];
      },
      replace: (to: string) => {
        went = ["replace", to];
      }
    }
  });
  listener?.({
    destination: { url },
    navigationType: event.navigationType ?? "push",
    cancelable: event.cancelable ?? true,
    formData: event.formData ?? null,
    preventDefault: () => {
      prevented = true;
    }
  });

  return { prevented, went };
};

/** A dev server whose sandbox answers every request with `answer`, remembering what it was asked with. */
const withSandbox = async <T>(
  answer: Handler,
  use: (port: number, asked: IncomingHttpHeaders[]) => Promise<T>
): Promise<T> => {
  const asked: IncomingHttpHeaders[] = [];

  return serving(
    (request, response) => {
      asked.push(request.headers);
      answer(request, response);
    },
    async (control) =>
      devServer(
        (_, response) => {
          response.writeHead(500).end();
        },
        async (port) => use(port, asked),
        `http://127.0.0.1:${String(control)}`
      )
  );
};

/** What `use` is given by `throughTunnel`: the dev server's port, the stand-in's, the set of faces its tunnels give, and what takes that set away again, the sets of faces the door answers at beside its own, and what the sandbox was asked with. */
interface Tunnelled {
  readonly port: number;
  readonly tunnel: number;
  readonly set: Tunnels;
  readonly remove: () => void;
  readonly sets: FaceSets;
  readonly asked: IncomingHttpHeaders[];
}

/** A dev server behind the door and its step, as the app at web.internal, whose own responses `app` writes, with a sandbox that answers with `sandbox`, and a stand-in for tunnels in front of it, whose set of faces the door answers at, with `hosts` given tunnels already. */
const throughTunnel = async <T>(
  hosts: readonly string[],
  app: Handler,
  use: (tunnelled: Tunnelled) => Promise<T>,
  sandbox: Handler = (_, response) => {
    response.writeHead(500).end();
  }
): Promise<T> => {
  const asked: IncomingHttpHeaders[] = [];
  const sets = faceSets();

  return serving(
    (request, response) => {
      asked.push(request.headers);
      sandbox(request, response);
    },
    async (control) => {
      let listening = 0;
      const options: DoorOptions = {
        control: `http://127.0.0.1:${String(control)}`,
        app: APP,
        port: () => listening,
        faces: sets
      };

      return serving(
        (request, response) => {
          door(options)(request, response, () => {
            app(request, response);
          });
        },
        async (port) => {
          listening = port;

          await using tunnel = await standIn(port);

          const set = tunnels(tunnel.port, hosts);

          using remove = sets.add(set, anyone);

          // Awaited here, so the stand-in is there for as long as it's used.
          const used = await use({
            port,
            tunnel: tunnel.port,
            set,
            remove,
            sets,
            asked
          });

          return used;
        },
        (server) => {
          doorstep(server, options);
        }
      );
    }
  );
};

/** The names of what a tunnel says of its hop, among a request's headers. */
const forwarding = (headers: IncomingHttpHeaders | undefined): string[] =>
  Object.keys(headers ?? {}).filter(
    (name) => name === "forwarded" || name.startsWith("x-forwarded-")
  );

describe("the door", () => {
  describe("a page of the dev server's own", () => {
    // A framework that streams its pages sends the head before it has the rest: the script has to be in what's sent first, or the page could send the browser on before it's listening.
    it("is given the script before the end of its head, as it streams", async () => {
      await devServer(
        (_, response) => {
          response.writeHead(200, {
            "content-type": "text/html; charset=utf-8"
          });
          response.write("<!doctype html><html><head><title>Streamed");
          response.write("</title></head><body>");
          setTimeout(() => {
            response.end("<p>Later</p></body></html>");
          }, 50);
        },
        async (port) => {
          const answer = await ask(port, `localhost:${String(port)}`);
          const script = scriptIn(answer.body) ?? "";

          expect(script).not.toBe("");
          expect(String(answer.body)).toBe(
            steered(
              "<!doctype html><html><head><title>Streamed</title></head><body><p>Later</p></body></html>",
              script
            )
          );
          expect(answer.headers["transfer-encoding"]).toBe("chunked");
        }
      );
    });

    // Vite sends its pages with a Content-Length: a page longer than it says is cut short.
    it("keeps its Content-Length true, whether it was set before or handed to writeHead", async () => {
      for (const app of [
        (_: IncomingMessage, response: ServerResponse): void => {
          response.setHeader("content-type", "text/html");
          response.setHeader("content-length", Buffer.byteLength(PAGE));
          response.end(PAGE);
        },
        (_: IncomingMessage, response: ServerResponse): void => {
          response
            .writeHead(200, {
              "Content-Type": "text/html",
              "Content-Length": String(Buffer.byteLength(PAGE))
            })
            .end(PAGE);
        }
      ]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one server after another, each on its own port.
        await devServer(app, async (port) => {
          const answer = await ask(port, `localhost:${String(port)}`);

          expect(String(answer.body)).toBe(
            steered(PAGE, scriptIn(answer.body) ?? "")
          );
          expect(Number(answer.headers["content-length"])).toBe(
            answer.body.length
          );
        });
      }
    });

    it("is given the script at its end when no part of it ends its head", async () => {
      const headless = "<!doctype html><p>No head of its own</p>";

      await devServer(
        (_, response) => {
          response.writeHead(200, { "content-type": "text/html" });
          response.write("<!doctype html><html><head><title>Split</");
          response.end("head><body></body></html>");
        },
        async (port) => {
          const { body } = await ask(port, `localhost:${String(port)}`);
          const script = scriptIn(body) ?? "";

          expect(String(body)).toBe(
            `<!doctype html><html><head><title>Split</head><body></body></html><script>${script}</script>`
          );
        }
      );
      await devServer(
        (_, response) => {
          response
            .writeHead(200, { "content-type": "text/html" })
            .end(headless);
        },
        async (port) => {
          const { body } = await ask(port, `localhost:${String(port)}`);

          expect(String(body)).toBe(
            `${headless}<script>${scriptIn(body) ?? ""}</script>`
          );
        }
      );
    });

    // A page's policy may allow only its own scripts: the door's has to be let in by its hash, and nothing else let in with it.
    it.each([
      ["script-src 'self'", "script-src 'self' HASH"],
      [
        "script-src 'none'; style-src 'self'",
        "script-src HASH; style-src 'self'"
      ],
      ["default-src 'self'", "default-src 'self'; script-src 'self' HASH"],
      [
        "default-src 'none'; script-src-elem 'nonce-abc'; script-src 'self'",
        "default-src 'none'; script-src-elem 'nonce-abc' HASH; script-src 'self'"
      ],
      [
        "script-src 'nonce-abc' 'unsafe-inline'",
        "script-src 'nonce-abc' 'unsafe-inline' HASH"
      ],
      // Any inline script runs already, and a hash beside 'unsafe-inline' would stop the page's own.
      ["script-src 'unsafe-inline'", "script-src 'unsafe-inline'"],
      // No rule for scripts: any runs.
      ["img-src *", "img-src *"],
      // Two policies, each enforced on its own.
      [
        "default-src 'self', script-src 'none'",
        "default-src 'self'; script-src 'self' HASH,script-src HASH"
      ]
    ])("lets the script run under %j", async (policy, permitted) => {
      await devServer(
        (_, response) => {
          response
            .writeHead(200, {
              "content-type": "text/html",
              "content-security-policy": policy
            })
            .end(PAGE);
        },
        async (port) => {
          const answer = await ask(port, `localhost:${String(port)}`);
          const script = scriptIn(answer.body);
          const hash = createHash("sha256")
            .update(script ?? "")
            .digest("base64");

          expect(script).toBeDefined();
          expect(answer.headers["content-security-policy"]).toBe(
            permitted.replaceAll("HASH", `'sha256-${hash}'`)
          );
        }
      );
    });

    // The door stands in front of every module, image and API answer the dev server sends.
    it("leaves anything that isn't a page as it was, byte for byte", async () => {
      const json = Buffer.from('{"page":"<html><head></head></html>"}');
      const image = Buffer.from([
        0x89,
        0x50,
        0x4e,
        0x47,
        ...Buffer.from("</head>"),
        0x00,
        0xff
      ]);
      const compressed = gzipSync(PAGE);
      const sent = new Map<string, [Record<string, string>, Buffer]>([
        ["/data", [{ "content-type": "application/json" }, json]],
        ["/image", [{ "content-type": "image/png" }, image]],
        [
          "/page.gz",
          [
            { "content-type": "text/html", "content-encoding": "gzip" },
            compressed
          ]
        ]
      ]);

      await devServer(
        (request, response) => {
          const [headers, body] = sent.get(request.url ?? "") ?? [{}, json];

          for (const [name, value] of Object.entries(headers)) {
            response.setHeader(name, value);
          }

          response.setHeader("content-length", body.length);
          response.setHeader("content-security-policy", "script-src 'self'");
          response.end(body);
        },
        async (port) => {
          for (const [path, [headers, body]] of sent) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- one response after another.
            const answer = await ask(port, `localhost:${String(port)}`, {
              path
            });

            expect(answer.body.equals(body)).toBe(true);
            expect(answer.headers).toMatchObject({
              ...headers,
              "content-length": String(body.length),
              "content-security-policy": "script-src 'self'"
            });
          }
        }
      );
    });

    // A browser on the sandbox's proxy asks for the app by its sandbox host, where the sandbox's addresses are real, and a HEAD has no page to give the script.
    it("is left as it is for a browser on the sandbox's proxy, and for a HEAD", async () => {
      await devServer(
        (_, response) => {
          response
            .writeHead(200, {
              "content-type": "text/html",
              "content-length": String(Buffer.byteLength(PAGE))
            })
            .end(PAGE);
        },
        async (port) => {
          const inside = await ask(port, APP);
          const head = await ask(port, `localhost:${String(port)}`, {
            method: "HEAD"
          });

          expect(String(inside.body)).toBe(PAGE);
          expect(head.headers["content-length"]).toBe(
            String(Buffer.byteLength(PAGE))
          );
        }
      );
    });
  });

  describe("the script it gives a page", () => {
    // Where a page's script sends the browser has to be where a redirect there would have been translated to, or the two ways of signing in would end in different places.
    it("has the page go where a redirect to the same address would, as the same kind of navigation", async () => {
      const { script, port } = await scriptOf();

      for (const [url, navigationType] of [
        [
          "https://alice.terrarium.test/oauth/authorize?request_uri=1#top",
          "push"
        ],
        [
          "https://reference.terrarium.test/oauth/authorize/redirect?code=1",
          "replace"
        ],
        [`https://${APP}/oauth/callback?code=1`, "push"],
        ["https://groups.internal/", "reload"]
      ] as const) {
        expect(navigate(script, url, { navigationType })).toEqual({
          prevented: true,
          went: [
            navigationType === "replace" ? "replace" : "assign",
            outward(url, APP, port)
          ]
        });
      }
    });

    it("leaves every other navigation alone", async () => {
      const { script } = await scriptOf();
      const alone = { prevented: false, went: undefined };

      // The network's own addresses.
      expect(navigate(script, "https://bsky.app/")).toEqual(alone);
      expect(navigate(script, "https://example.test.com/")).toEqual(alone);
      // A form posted to the sandbox, which would lose what it posts.
      expect(
        navigate(script, "https://alice.terrarium.test/oauth/authorize", {
          formData: {}
        })
      ).toEqual(alone);
      // One the browser won't let a page stop, such as going back.
      expect(
        navigate(script, "https://alice.terrarium.test/", {
          navigationType: "traverse",
          cancelable: false
        })
      ).toEqual(alone);
    });

    // In a browser without the Navigation API, a page is as it was before the door had a script.
    it("does nothing in a browser without the Navigation API", async () => {
      const { script } = await scriptOf();

      expect(
        navigate(script, "https://alice.terrarium.test/", {}, false)
      ).toEqual({ prevented: false, went: undefined });
    });
  });

  describe("a sandbox host's page", () => {
    // The reference PDS's sign-in page sends the browser on from its own script, at its own sandbox address, and takes a sign-in only from a navigation whose Referer is that page.
    it("is given the script too, and the sandbox is told the request came from the host's own page, as a navigation", async () => {
      await withSandbox(
        (_, response) => {
          response
            .writeHead(200, [
              "content-type",
              "text/html",
              "content-security-policy",
              "default-src 'none'; script-src 'self'",
              "set-cookie",
              "device=1; Path=/; Secure; HttpOnly",
              "set-cookie",
              "csrf=2; Path=/; Secure"
            ])
            .end(PAGE);
        },
        async (port, asked) => {
          const face = `reference.terrarium.test.localhost:${String(port)}`;
          const answer = await ask(port, face, {
            path: "/oauth/authorize?request_uri=1",
            headers: {
              referer: `http://${face}/oauth/authorize?request_uri=1`,
              origin: `http://${face}`,
              "sec-fetch-mode": "navigate",
              "sec-fetch-site": "same-origin",
              "accept-encoding": "gzip, br"
            }
          });
          const script = scriptIn(answer.body) ?? "";
          const hash = createHash("sha256").update(script).digest("base64");

          expect(String(answer.body)).toBe(steered(PAGE, script));
          expect(answer.headers["content-security-policy"]).toBe(
            `default-src 'none'; script-src 'self' 'sha256-${hash}'`
          );
          expect(answer.headers["set-cookie"]).toEqual([
            "device=1; Path=/; Secure; HttpOnly",
            "csrf=2; Path=/; Secure"
          ]);
          expect(asked[0]).toMatchObject({
            "x-terrarium-url":
              "https://reference.terrarium.test/oauth/authorize?request_uri=1",
            referer:
              "https://reference.terrarium.test/oauth/authorize?request_uri=1",
            origin: "https://reference.terrarium.test",
            "sec-fetch-mode": "navigate",
            "sec-fetch-site": "same-origin"
          });
          // Asked for as it is, so a page comes back as one the door can give its script.
          expect(asked[0]).not.toHaveProperty("accept-encoding");
        }
      );
    });

    it("is told nothing of a page elsewhere that the request came from", async () => {
      await withSandbox(
        (_, response) => {
          response.writeHead(200, { "content-type": "text/plain" }).end("ok");
        },
        async (port, asked) => {
          await ask(port, `alice.terrarium.test.localhost:${String(port)}`, {
            headers: { referer: `http://localhost:${String(port)}/` }
          });

          expect(asked[0]).not.toHaveProperty("referer");
        }
      );
    });

    it("leaves what isn't a page as the sandbox sent it, and says when the sandbox has no such host", async () => {
      const json = Buffer.from('{"did":"did:plc:alice"}');

      await withSandbox(
        (request, response) => {
          if (request.headers["x-terrarium-url"]?.includes("nobody") === true) {
            response.writeHead(502, { "x-terrarium-unowned": "1" }).end();

            return;
          }

          response
            .writeHead(200, {
              "content-type": "application/json",
              "content-security-policy": "default-src 'none'"
            })
            .end(json);
        },
        async (port) => {
          const answer = await ask(
            port,
            `alice.terrarium.test.localhost:${String(port)}`,
            { path: "/xrpc/com.atproto.server.describeServer" }
          );
          const nobody = await ask(
            port,
            `nobody.terrarium.test.localhost:${String(port)}`
          );

          expect(answer.body.equals(json)).toBe(true);
          expect(answer.headers["content-security-policy"]).toBe(
            "default-src 'none'"
          );
          expect(nobody).toMatchObject({ status: 404 });
          expect(String(nobody.body)).toBe(
            "The sandbox has no nobody.terrarium.test."
          );
        }
      );
    });
  });

  // Another device reaches the dev server through tunnels, each with an address of its own, none of which is this machine's. A browser that came in at one of them can reach nothing at `.localhost`, so everywhere it's sent has to be another of the same set's addresses.
  describe("at another set's addresses", () => {
    it("sends a redirect to a sandbox host to that host's address in the same set, or by way of its path while the host has none yet", async () => {
      const redirects = new Map([
        [
          "/sign-in",
          "https://alice.terrarium.test/oauth/authorize?request_uri=1"
        ],
        [
          "/later",
          "https://bob.terrarium.test/oauth/authorize?request_uri=2#top"
        ],
        ["/back", `https://${APP}/oauth/callback?code=1`]
      ]);

      await throughTunnel(
        ["alice.terrarium.test"],
        (request, response) => {
          response
            .writeHead(302, { location: redirects.get(request.url ?? "") })
            .end();
        },
        async ({ tunnel, set }) => {
          const app = `app.tunnel.example:${String(tunnel)}`;

          await expect(
            ask(tunnel, app, { path: "/sign-in" })
          ).resolves.toMatchObject({
            headers: {
              location: `http://alice-terrarium-test.tunnel.example:${String(tunnel)}/oauth/authorize?request_uri=1`
            }
          });
          await expect(
            ask(tunnel, app, { path: "/back" })
          ).resolves.toMatchObject({
            headers: { location: `http://${app}/oauth/callback?code=1` }
          });

          // Bob has no tunnel yet: the browser goes by the door's path, where one is opened for him, and then to it.
          const later =
            (await ask(tunnel, app, { path: "/later" })).headers.location ?? "";

          expect(later).toBe(
            `/@terrarium/go?to=${encodeURIComponent("https://bob.terrarium.test/oauth/authorize?request_uri=2#top")}`
          );
          expect(set.opened).toEqual([]);
          await expect(
            ask(tunnel, app, { path: later })
          ).resolves.toMatchObject({
            status: 302,
            headers: {
              location: `http://bob-terrarium-test.tunnel.example:${String(tunnel)}/oauth/authorize?request_uri=2#top`
            }
          });
          expect(set.opened).toEqual(["bob.terrarium.test"]);
        }
      );
    });

    // The app is shown a request at the set's address as one at `http://localhost:<port>`, so a framework that makes a redirect whole from the request's URL, as SvelteKit's `redirect(303, new URL("/x", url))` does, names this machine: a browser on another device would go to its own.
    it("never sends a browser on another device to its own machine when the app redirects to its own address here", async () => {
      await throughTunnel(
        [],
        (request, response) => {
          const port = (request.headers.host ?? "").replace(/^.*:/u, "");
          const to = new Map([
            ["/localhost", `http://localhost:${port}/x?y=1#z`],
            ["/ipv4", `http://127.0.0.1:${port}/x`],
            ["/ipv6", `http://[::1]:${port}/x`],
            // Another server on this machine is the developer's own business.
            ["/elsewhere", "http://localhost:1/x"]
          ]).get(request.url ?? "");

          response.writeHead(303, { location: to }).end();
        },
        async ({ tunnel }) => {
          const app = `app.tunnel.example:${String(tunnel)}`;
          const redirected = await Promise.all(
            ["/localhost", "/ipv4", "/ipv6", "/elsewhere"].map(
              async (path) =>
                (await ask(tunnel, app, { path })).headers.location
            )
          );

          expect(redirected).toEqual([
            `http://${app}/x?y=1#z`,
            `http://${app}/x`,
            `http://${app}/x`,
            "http://localhost:1/x"
          ]);
        }
      );
    });

    // A `.localhost` name is this machine too, wherever it's opened: one an app or the sandbox names for a sandbox host has to become that host's address in the set, or a browser on another device would go to its own machine.
    it("never sends a browser on another device to its own machine when a redirect names a sandbox host at its .localhost name", async () => {
      let devPort = 0;

      await throughTunnel(
        ["alice.terrarium.test"],
        (request, response) => {
          response
            .writeHead(302, {
              location: `http://${request.url === "/later" ? "bob" : "alice"}.terrarium.test.localhost:${String(devPort)}/oauth/authorize?request_uri=1`
            })
            .end();
        },
        async ({ port, tunnel }) => {
          devPort = port;

          const app = `app.tunnel.example:${String(tunnel)}`;
          const alice = `alice-terrarium-test.tunnel.example:${String(tunnel)}`;

          await expect(ask(tunnel, app)).resolves.toMatchObject({
            headers: {
              location: `http://${alice}/oauth/authorize?request_uri=1`
            }
          });
          // Bob has no tunnel yet: by way of the door's path, as a redirect to his sandbox address would go.
          await expect(
            ask(tunnel, app, { path: "/later" })
          ).resolves.toMatchObject({
            headers: {
              location: `/@terrarium/go?to=${encodeURIComponent("https://bob.terrarium.test/oauth/authorize?request_uri=1")}`
            }
          });
          // And as the sandbox answers for a host, at the app's `.localhost` name.
          await expect(ask(tunnel, alice)).resolves.toMatchObject({
            headers: { location: `http://${app}/callback?code=1` }
          });
        },
        (_, response) => {
          response
            .writeHead(302, {
              location: `http://${APP}.localhost:${String(devPort)}/callback?code=1`
            })
            .end();
        }
      );
    });

    // At the door's own faces the browser is on this machine, where its own address is the right one: nothing there changes.
    it("leaves a redirect to this machine's own address alone for a browser on this machine", async () => {
      await devServer(
        (request, response) => {
          response
            .writeHead(303, {
              location: `http://${request.headers.host ?? ""}/x?y=1#z`
            })
            .end();
        },
        async (port) => {
          for (const host of [
            `localhost:${String(port)}`,
            `127.0.0.1:${String(port)}`
          ]) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- one request after another.
            await expect(ask(port, host)).resolves.toMatchObject({
              headers: { location: `http://${host}/x?y=1#z` }
            });
          }
        }
      );
    });

    // The account's sign-in page is reached at its own tunnel: the sandbox must be asked for it as it would be at its own address, and what comes back must keep the browser among the tunnels.
    it("answers for a sandbox host at its address in the set as at .localhost, and translates what comes back with the set's addresses", async () => {
      await throughTunnel(
        ["reference.terrarium.test"],
        (_, response) => {
          response.writeHead(500).end();
        },
        async ({ tunnel, asked }) => {
          const face = `reference-terrarium-test.tunnel.example:${String(tunnel)}`;
          const page = await ask(tunnel, face, {
            path: "/oauth/authorize?request_uri=1",
            headers: {
              referer: `http://${face}/oauth/authorize?request_uri=1`,
              origin: `http://${face}`,
              "sec-fetch-mode": "navigate"
            }
          });
          const back = await ask(tunnel, face, {
            path: "/oauth/authorize/redirect?code=1"
          });
          const script = scriptIn(page.body) ?? "";
          const hash = createHash("sha256").update(script).digest("base64");

          expect(String(page.body)).toBe(steered(PAGE, script));
          expect(page.headers["content-security-policy"]).toBe(
            `default-src 'none'; script-src 'self' 'sha256-${hash}'`
          );
          expect(back.headers.location).toBe(
            `http://app.tunnel.example:${String(tunnel)}/oauth/callback?code=1`
          );
          expect(asked[0]).toMatchObject({
            "x-terrarium-url":
              "https://reference.terrarium.test/oauth/authorize?request_uri=1",
            referer:
              "https://reference.terrarium.test/oauth/authorize?request_uri=1",
            origin: "https://reference.terrarium.test",
            "sec-fetch-mode": "navigate"
          });
          expect(forwarding(asked[0])).toEqual([]);
        },
        (request, response) => {
          if (request.headers["x-terrarium-url"]?.includes("/redirect")) {
            response
              .writeHead(302, {
                location: `https://${APP}/oauth/callback?code=1`
              })
              .end();

            return;
          }

          response
            .writeHead(200, {
              "content-type": "text/html",
              "content-security-policy": "default-src 'none'; script-src 'self'"
            })
            .end(PAGE);
        }
      );
    });

    // A page's script can't work out a tunnel's address, which may not even exist yet: it goes by the door's path at the address it's at, which knows.
    it("has a page served through the set go by the door's path, which sends it on to the address in the same set", async () => {
      await throughTunnel(
        ["alice.terrarium.test"],
        (_, response) => {
          response
            .writeHead(200, {
              "content-type": "text/html",
              "content-security-policy": "script-src 'self'"
            })
            .end(PAGE);
        },
        async ({ tunnel }) => {
          const app = `app.tunnel.example:${String(tunnel)}`;
          const page = await ask(tunnel, app);
          const script = scriptIn(page.body) ?? "";
          const hash = createHash("sha256").update(script).digest("base64");

          expect(page.headers["content-security-policy"]).toBe(
            `script-src 'self' 'sha256-${hash}'`
          );

          for (const [url, at] of [
            [
              "https://alice.terrarium.test/oauth/authorize?request_uri=1#top",
              `http://alice-terrarium-test.tunnel.example:${String(tunnel)}/oauth/authorize?request_uri=1#top`
            ],
            [
              `https://${APP}/oauth/callback?code=1`,
              `http://${app}/oauth/callback?code=1`
            ]
          ] as const) {
            const { prevented, went } = navigate(script, url, {
              navigationType: "replace"
            });

            expect({ prevented, went }).toEqual({
              prevented: true,
              went: ["replace", `/@terrarium/go?to=${encodeURIComponent(url)}`]
            });
            // oxlint-disable-next-line eslint/no-await-in-loop -- one navigation after another.
            await expect(
              ask(tunnel, app, { path: went?.[1] ?? "" })
            ).resolves.toMatchObject({
              status: 302,
              headers: { location: at }
            });
          }
        }
      );
    });

    // Through a tunnel, a browser posts a form from the tunnel's address, and the tunnel says it came over https. A framework that builds the request's URL from Host and x-forwarded-proto, as a Worker under @cloudflare/vite-plugin does, and refuses a form from any other origin, would refuse every one: the dev server has to be shown what a browser on this machine would have sent.
    it("presents a form posted to the app through a tunnel as one posted on this machine, so the app's same-origin check lets it in, and still refuses one from elsewhere", async () => {
      const seen: IncomingHttpHeaders[] = [];

      await throughTunnel(
        [],
        (request, response) => {
          const self = `${String(request.headers["x-forwarded-proto"] ?? "http")}://${request.headers.host ?? ""}`;

          seen.push(request.headers);

          if (request.headers.origin !== self) {
            response
              .writeHead(403, { "content-type": "text/plain" })
              .end(
                `Cross-site POST form submissions are forbidden: ${String(request.headers.origin)} isn't ${self}`
              );

            return;
          }

          void buffer(request).then((body) =>
            response.writeHead(200, { "content-type": "text/plain" }).end(body)
          );
        },
        async ({ port, tunnel }) => {
          const app = `app.tunnel.example:${String(tunnel)}`;
          const post = async (from: string): Promise<Answer> =>
            ask(tunnel, app, {
              path: "/sign-in",
              method: "POST",
              headers: {
                origin: new URL(from).origin,
                referer: from,
                "content-type": "application/x-www-form-urlencoded"
              },
              body: "handle=alice.test"
            });
          const posted = await post(`http://${app}/form`);

          expect({ status: posted.status, body: String(posted.body) }).toEqual({
            status: 200,
            body: "handle=alice.test"
          });
          expect(seen[0]).toMatchObject({
            host: `localhost:${String(port)}`,
            origin: `http://localhost:${String(port)}`,
            referer: `http://localhost:${String(port)}/form`
          });
          expect(forwarding(seen[0])).toEqual([]);

          // From a page elsewhere: its Origin is left for the app to refuse, and nothing is said of the page.
          await expect(
            post("https://attacker.example/form")
          ).resolves.toMatchObject({ status: 403 });
          expect(seen[1]).toMatchObject({ origin: "https://attacker.example" });
          expect(seen[1]).not.toHaveProperty("referer");
        }
      );
    });

    // A host no set has is as it always was: the door can't tell it from the dev server's own address, and Vite refuses it unless it knows it.
    it("leaves a request at an address in no set as it was before", async () => {
      const seen: IncomingHttpHeaders[] = [];

      await throughTunnel(
        ["alice.terrarium.test"],
        (request, response) => {
          seen.push(request.headers);
          response
            .writeHead(302, { location: "https://alice.terrarium.test/" })
            .end();
        },
        async ({ port, tunnel }) => {
          const stranger = `stranger.tunnel.example:${String(tunnel)}`;
          const answer = await ask(tunnel, stranger, {
            headers: { origin: `http://${stranger}` }
          });

          expect(answer.headers.location).toBe(
            outward("https://alice.terrarium.test/", APP, port)
          );
          expect(seen[0]).toMatchObject({
            host: stranger,
            origin: `http://${stranger}`,
            "x-forwarded-proto": "https"
          });
        }
      );
    });

    // Tunnels close: an address that was a set's is nobody's once the set is gone.
    it("stops answering at a set's addresses once the set is removed", async () => {
      const seen: (string | undefined)[] = [];

      await throughTunnel(
        ["alice.terrarium.test"],
        (request, response) => {
          seen.push(request.headers.host);
          response.writeHead(200).end();
        },
        async ({ port, tunnel, remove, asked }) => {
          const app = `app.tunnel.example:${String(tunnel)}`;
          const alice = `alice-terrarium-test.tunnel.example:${String(tunnel)}`;

          await ask(tunnel, app);
          await ask(tunnel, alice);
          remove();
          await ask(tunnel, app);
          await ask(tunnel, alice);

          expect(seen).toEqual([`localhost:${String(port)}`, app, alice]);
          // Asked for alice once, while the set was there.
          expect(asked).toHaveLength(1);
        },
        (_, response) => {
          response.writeHead(200).end();
        }
      );
    });

    // The path takes where it sends the browser from its query, so a link anyone can write: it must send a browser only to one of the sandbox's own hosts, at its address in the set the browser is in, and never have a set open a tunnel to anything else.
    it("sends a browser from its path only to the sandbox's own hosts, at their addresses in the same set", async () => {
      const seen: (string | undefined)[] = [];

      await throughTunnel(
        ["alice.terrarium.test"],
        (request, response) => {
          seen.push(request.url);
          response.writeHead(200).end();
        },
        async ({ port, tunnel, set: one, sets }) => {
          const two = tunnels(tunnel, ["alice.terrarium.test"], {
            domain: "two.example"
          });

          // oxlint-disable-next-line eslint/no-unused-vars -- held for its scope, which is what `using` is for.
          using _two = sets.add(two, anyone);

          const go = async (
            to: string,
            at = `app.tunnel.example:${String(tunnel)}`
          ): Promise<Answer> =>
            ask(tunnel, at, {
              path: `/@terrarium/go?to=${encodeURIComponent(to)}`
            });

          await expect(
            go("https://alice.terrarium.test/x")
          ).resolves.toMatchObject({
            headers: {
              location: `http://alice-terrarium-test.tunnel.example:${String(tunnel)}/x`
            }
          });
          await expect(
            go(
              "https://alice.terrarium.test/x",
              `app.two.example:${String(tunnel)}`
            )
          ).resolves.toMatchObject({
            headers: {
              location: `http://alice-terrarium-test.two.example:${String(tunnel)}/x`
            }
          });
          // Whatever comes before the host is left behind.
          await expect(
            go("https://attacker.example@alice.terrarium.test/x")
          ).resolves.toMatchObject({
            headers: {
              location: `http://alice-terrarium-test.tunnel.example:${String(tunnel)}/x`
            }
          });

          const refused = await Promise.all(
            [
              "https://attacker.example/",
              "https://alice.terrarium.test.attacker.example/",
              "//attacker.example/",
              // oxlint-disable-next-line eslint/no-script-url -- refused, which is what's tested.
              "javascript:alert(1)",
              "http://127.0.0.1:1/",
              ""
            ].map(async (to) => {
              const { status, headers } = await go(to);

              return { to, status, location: headers.location };
            })
          );

          expect(refused).toEqual(
            refused.map(({ to }) => ({ to, status: 400, location: undefined }))
          );
          expect([...one.opened, ...two.opened]).toEqual([]);

          // At this machine's own address the path is the app's, as it always was.
          await ask(port, `localhost:${String(port)}`, {
            path: "/@terrarium/go?to=https%3A%2F%2Fattacker.example%2F"
          });

          expect(seen).toEqual([
            "/@terrarium/go?to=https%3A%2F%2Fattacker.example%2F"
          ]);
        }
      );
    });
  });
});
