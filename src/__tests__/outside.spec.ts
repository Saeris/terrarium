import { createHash } from "node:crypto";
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse
} from "node:http";
import { connect, type AddressInfo } from "node:net";
import { buffer } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vite-plus/test";
import { door, entrance, outward, type Gate, type Inside } from "../outside";
import { anyone, standIn, switchboard, tunnels, type Tunnels } from "./tunnel";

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
      door({ control, app: APP, port: () => listening })(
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

/** What `use` is given by `throughTunnel`: the dev server's port, the stand-in's, the set of faces its tunnels give, what closes the set's entrances, how to open another set under a domain of its own, and what the sandbox was asked with. */
interface Tunnelled {
  readonly port: number;
  readonly tunnel: number;
  readonly set: Tunnels;
  readonly close: () => Promise<void>;
  /** The port of each entrance of the first set, by the host it's for. */
  readonly targets: ReadonlyMap<string | undefined, number>;
  readonly another: (domain: string) => Promise<Tunnels>;
  readonly asked: IncomingHttpHeaders[];
}

/** A dev server behind the door, as the app at web.internal, whose own responses `app` writes, with a sandbox that answers with `sandbox`, and a stand-in for tunnels in front of it, to the entrances of a set of faces that lets in whoever `gate` does, with `hosts` given tunnels already. */
const throughTunnel = async <T>(
  hosts: readonly string[],
  app: Handler,
  use: (tunnelled: Tunnelled) => Promise<T>,
  sandbox: Handler = (_, response) => {
    response.writeHead(500).end();
  },
  gate: Gate = anyone
): Promise<T> => {
  const asked: IncomingHttpHeaders[] = [];

  return serving(
    (request, response) => {
      if (request.url === "/hosts") {
        response.end(
          JSON.stringify(
            ["alice", "bob"].map((name) => `${name}.terrarium.test`)
          )
        );

        return;
      }

      asked.push(request.headers);
      sandbox(request, response);
    },
    async (control) => {
      let listening = 0;
      let inside: Inside | undefined;
      const options = {
        control: `http://127.0.0.1:${String(control)}`,
        app: APP,
        port: () => listening
      };

      return serving(
        (request, response) => {
          door(options)(request, response, () => {
            app(request, response);
          });
        },
        async (port) => {
          listening = port;

          const board = switchboard();

          await using tunnel = await standIn((at) => board.get(at));
          await using entrances = new AsyncDisposableStack();

          const targets = new Map<string | undefined, number>();

          const open = async (
            already: readonly string[],
            domain?: string
          ): Promise<Tunnels> => {
            let set: Tunnels | undefined;

            set = await tunnels(tunnel.port, board, already, {
              ...(domain !== undefined && { domain })
            })({
              listen: async (host) => {
                const opened = entrances.use(
                  await entrance({
                    gate,
                    host,
                    faces: () => set,
                    inside: () => inside
                  })
                );

                if (domain === undefined) {
                  targets.set(host, Number(new URL(opened.target).port));
                }

                return opened;
              }
            });

            return set;
          };

          // Awaited here, so the stand-in is there for as long as it's used.
          const used = await use({
            port,
            tunnel: tunnel.port,
            set: await open(hosts),
            close: async () => entrances.disposeAsync(),
            targets,
            another: async (domain) => open(hosts, domain),
            asked
          });

          return used;
        },
        (server) => {
          inside = { ...options, server };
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

    // The dev server's own port is this machine's door: what a request there says its `Host` is gets it nothing, whether it's a set's address or a stranger's, as Vite's own check on hosts can be turned off.
    it("takes nothing at the dev server's own port for a request at a set's address, whatever its Host", async () => {
      const seen: IncomingHttpHeaders[] = [];

      await throughTunnel(
        ["alice.terrarium.test"],
        (request, response) => {
          seen.push(request.headers);
          response
            .writeHead(302, { location: "https://alice.terrarium.test/" })
            .end();
        },
        async ({ port, set, asked }) => {
          for (const origin of [
            set.app,
            set.origin("alice.terrarium.test") ?? "",
            "http://stranger.tunnel.example"
          ]) {
            const { host } = new URL(origin);
            // oxlint-disable-next-line eslint/no-await-in-loop -- one request after another.
            const answer = await ask(port, host, { headers: { origin } });

            // As the door answers a browser on this machine.
            expect(answer.headers.location).toBe(
              outward("https://alice.terrarium.test/", APP, port)
            );
            expect(seen.at(-1)).toMatchObject({ host, origin });
          }

          expect(asked).toEqual([]);
        }
      );
    });

    // Whose address a request came in at is known by the listener it came in by: a tunnel that rewrites `Host`, as cloudflared does when it's told to, changes nothing.
    it("knows the address a request came in at by its entrance, whatever its Host", async () => {
      const seen: IncomingHttpHeaders[] = [];

      await throughTunnel(
        ["alice.terrarium.test"],
        (request, response) => {
          seen.push(request.headers);
          response
            .writeHead(302, { location: "https://alice.terrarium.test/" })
            .end();
        },
        async ({ port, set, asked, targets }) => {
          for (const host of [
            `localhost:${String(port)}`,
            APP,
            `${new URL(set.app).host}.`,
            `alice.terrarium.test.localhost:${String(port)}`
          ]) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- one request after another.
            const answer = await ask(targets.get(undefined) ?? 0, host);

            expect(answer.headers.location).toBe(
              `${set.origin("alice.terrarium.test") ?? ""}/`
            );
            expect(seen.at(-1)?.host).toBe(`localhost:${String(port)}`);
          }

          expect(asked).toEqual([]);

          await ask(
            targets.get("alice.terrarium.test") ?? 0,
            `localhost:${String(port)}`
          );

          expect(asked.at(-1)).toMatchObject({
            "x-terrarium-url": "https://alice.terrarium.test/"
          });
        }
      );
    });

    // Tunnels outlive what they lead to, when a process is killed or a restart drops the plugin: each has to be left with nothing at its end.
    it("leaves a tunnel with nothing at its end once its entrance is closed", async () => {
      const seen: (string | undefined)[] = [];

      await throughTunnel(
        ["alice.terrarium.test"],
        (request, response) => {
          seen.push(request.url);
          response.writeHead(200).end();
        },
        async ({ tunnel, set, close, asked }) => {
          const at = [set.app, set.origin("alice.terrarium.test") ?? ""].map(
            (origin) => new URL(origin).host
          );
          const answers = async (): Promise<number[]> =>
            Promise.all(
              at.map(async (host) => (await ask(tunnel, host)).status)
            );

          await expect(answers()).resolves.toEqual([200, 200]);
          await close();
          // The stand-in's own word for a tunnel nothing answers behind.
          await expect(answers()).resolves.toEqual([502, 502]);
          expect(seen).toHaveLength(1);
          expect(asked).toHaveLength(1);
        },
        (_, response) => {
          response.writeHead(200).end();
        }
      );
    });

    // A path of two slashes is no path to `new URL`, and a dev server is taken down by an error nobody catches: every request here is anyone's to write.
    it("turns away a target that isn't a path, and outlives whatever goes wrong with a request", async () => {
      await throughTunnel(
        ["alice.terrarium.test"],
        (request, response) => {
          if (request.url === "/throws") {
            throw new Error("a plugin's own mistake");
          }

          response.writeHead(200).end("the app");
        },
        async ({ tunnel, set, port }) => {
          const app = new URL(set.app).host;

          for (const path of [
            "//",
            "//evil.example/x",
            "/\\evil.example/x",
            "http://evil.example/",
            "/throws"
          ]) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- one request after another.
            await expect(ask(tunnel, app, { path })).resolves.toMatchObject({
              status: 403
            });
          }

          await expect(
            ask(tunnel, app, { headers: { referer: `${set.app}//` } })
          ).resolves.toMatchObject({ status: 200 });
          // Nor at this machine's own door.
          await expect(
            ask(port, `alice.terrarium.test.localhost:${String(port)}`, {
              path: "//",
              headers: { referer: "http://localhost//" }
            })
          ).resolves.toMatchObject({ status: 200 });
        },
        (_, response) => {
          response.writeHead(200).end();
        }
      );
    });

    // A gate may take a while to decide, as one that asks another service would, and whoever asked may hang up meanwhile.
    it("outlives whoever hangs up while the gate decides", async () => {
      let deciding = 0;

      await throughTunnel(
        [],
        (_, response) => {
          response.writeHead(200).end();
        },
        async ({ targets, set }) => {
          const { host } = new URL(set.app);

          for (const headers of ["", "Connection: Upgrade\r\nUpgrade: x\r\n"]) {
            const socket = connect(targets.get(undefined) ?? 0, "127.0.0.1");

            socket.on("error", () => undefined);
            socket.write(
              `POST / HTTP/1.1\r\nHost: ${host}\r\n${headers}Content-Length: 9\r\n\r\nhalf`
            );
            // oxlint-disable-next-line eslint/no-await-in-loop, eslint/no-loop-func -- one after another.
            await vi.waitFor(() => {
              expect(deciding).toBe(1);
            });
            socket.resetAndDestroy();
            // oxlint-disable-next-line eslint/no-await-in-loop, eslint/no-loop-func -- one after another.
            await vi.waitFor(() => {
              expect(deciding).toBe(0);
            });
          }
        },
        undefined,
        {
          async admit(request, at) {
            deciding += 1;
            await delay(100);
            deciding -= 1;

            return anyone.admit(request, at);
          }
        }
      );
    });

    // Vite tells a cache to keep a dependency for a year, and an edge cache keeps a script by its name: one that did would hand the project's source to whoever asked next, with no gate between.
    it("keeps every response out of the caches on its way, however its headers were given", async () => {
      const given = "public, max-age=31536000, s-maxage=60, immutable";

      await throughTunnel(
        ["alice.terrarium.test"],
        (request, response) => {
          switch (request.url ?? "") {
            case "/set": {
              response.setHeader("Cache-Control", given);
              response.setHeader("CDN-Cache-Control", "max-age=60");
              response.end("x");

              return;
            }
            case "/object": {
              response
                .writeHead(200, {
                  "Cache-Control": given,
                  "Surrogate-Control": "max-age=60",
                  "x-kept": "1"
                })
                .end("x");

              return;
            }
            case "/list": {
              response
                .writeHead(200, ["Cache-Control", given, "x-kept", "1"])
                .end("x");

              return;
            }
            default: {
              response.end("x");
            }
          }
        },
        async ({ tunnel, set }) => {
          const app = new URL(set.app).host;
          const alice = new URL(set.origin("alice.terrarium.test") ?? "").host;
          const kept = "private, max-age=31536000, immutable";

          for (const [host, path, expected] of [
            [app, "/set", kept],
            [app, "/object", kept],
            [app, "/list", kept],
            [app, "/none", "private"],
            [alice, "/", kept]
          ] as const) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- one request after another.
            const { headers } = await ask(tunnel, host, { path });

            expect(headers).toMatchObject({
              "cache-control": expected,
              "cdn-cache-control": "no-store",
              "cloudflare-cdn-cache-control": "no-store"
            });
            expect(headers).not.toHaveProperty("surrogate-control");
          }

          await expect(
            ask(tunnel, app, { path: "/list" })
          ).resolves.toMatchObject({ headers: { "x-kept": "1" } });
        },
        (_, response) => {
          response.writeHead(200, { "cache-control": given }).end("x");
        }
      );
    });

    // Vite's one path that acts on the machine rather than answers from it opens a file in the developer's editor. To Vite a viewer looks like the developer, so it can't tell.
    it("turns a viewer away from Vite's path that opens the developer's editor, however it's written", async () => {
      const seen: (string | undefined)[] = [];

      await throughTunnel(
        // Where another app in the sandbox would be: its dev server is on someone's machine too.
        ["alice.terrarium.test"],
        (request, response) => {
          seen.push(request.url);
          response.writeHead(200).end();
        },
        async ({ tunnel, set, asked }) => {
          for (const path of [
            "/__open-in-editor?file=x",
            "/x/..\\__open-in-editor?file=x",
            "/__OPEN-in-editor/?file=x",
            "/base/__open-in-editor.x?file=x",
            "/%5f_open-in-editor?file=x"
          ]) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- one request after another.
            const { status } = await ask(tunnel, new URL(set.app).host, {
              path
            });
            // Saying it's the app's own page, as anyone can who writes their own requests.
            // oxlint-disable-next-line eslint/no-await-in-loop -- one request after another.
            const { status: elsewhere } = await ask(
              tunnel,
              new URL(set.origin("alice.terrarium.test") ?? "").host,
              { path, headers: { "sec-fetch-site": "same-origin" } }
            );

            expect([status, elsewhere]).toEqual([403, 403]);
          }

          expect(asked).toEqual([]);

          await ask(tunnel, new URL(set.app).host, {
            path: "/x?__open-in-editor"
          });
          expect(seen).toEqual(["/x?__open-in-editor"]);
        }
      );
    });

    // A PDS passes on an XRPC request's headers to the service it proxies it to. The pages it signs people in with need theirs: the reference PDS shows one only to a navigation, and takes a sign-in only from its own page.
    it("leaves out where an XRPC request says it came from, and nothing of a sign-in's", async () => {
      await throughTunnel(
        ["alice.terrarium.test"],
        (_, response) => {
          response.end();
        },
        async ({ tunnel, set, asked }) => {
          const { host } = new URL(set.origin("alice.terrarium.test") ?? "");
          const said = {
            "sec-fetch-site": "same-origin",
            "sec-fetch-mode": "same-origin",
            "sec-fetch-dest": "empty"
          };

          for (const [path, kept] of [
            ["/xrpc/com.example.x", {}],
            ["/XRPC/com.example.x", {}],
            ["/%78rpc/com.example.x", {}],
            ["/x/../xrpc/com.example.x", {}],
            ["/@atproto/oauth-provider/~api/sign-in", said],
            ["/oauth/authorize?request_uri=/xrpc/", said]
          ] as const) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- one request after another.
            await ask(tunnel, host, { path, headers: said });
            expect(
              Object.fromEntries(
                Object.entries(asked.at(-1) ?? {}).filter(([name]) =>
                  name.startsWith("sec-fetch-")
                )
              )
            ).toEqual(kept);
          }
        },
        (_, response) => {
          response.end();
        }
      );
    });

    // A viewer can have a PDS ask for any address of the sandbox's, as an OAuth client's metadata, and it asks at the app's sandbox host, as if nobody were behind it. A browser says when it's the app's own page asking, which is the developer's.
    it("opens the developer's editor at the app's sandbox host only for the app's own page", async () => {
      const seen: (string | undefined)[] = [];

      await devServer(
        (request, response) => {
          seen.push(request.url);
          response.writeHead(200).end();
        },
        async (port) => {
          const path = "/__open-in-editor?file=main.js";
          const asking = async (site?: string): Promise<number> =>
            (
              await ask(port, APP, {
                path,
                headers: {
                  ...(site !== undefined && { "sec-fetch-site": site })
                }
              })
            ).status;

          await expect(asking()).resolves.toBe(403);
          await expect(asking("cross-site")).resolves.toBe(403);
          await expect(asking("none")).resolves.toBe(403);
          await expect(asking("same-origin")).resolves.toBe(200);
          await expect(
            ask(port, APP, { path: "/client-metadata.json" })
          ).resolves.toMatchObject({ status: 200 });
          expect(seen).toEqual([path, "/client-metadata.json"]);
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
        async ({ port, tunnel, set: one, another }) => {
          const two = await another("two.example");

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
