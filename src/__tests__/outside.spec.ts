import { createHash } from "node:crypto";
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse
} from "node:http";
import type { AddressInfo } from "node:net";
import { runInNewContext } from "node:vm";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vite-plus/test";
import { door, outward } from "../outside";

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

/** A server on the loopback, answering with `handler`, for as long as `use` runs. */
const serving = async <T>(
  handler: Handler,
  use: (port: number) => Promise<T>
): Promise<T> => {
  const server = createServer(handler);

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

/** What a browser gets when it asks for `path` at `host` on `port`. */
const ask = async (
  port: number,
  host: string,
  {
    path = "/",
    method = "GET",
    headers = {}
  }: { path?: string; method?: string; headers?: Record<string, string> } = {}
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
      .end();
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
});
