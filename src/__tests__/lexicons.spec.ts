import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  CompositeDidDocumentResolver,
  LocalActorResolver,
  PlcDidDocumentResolver,
  WellKnownHandleResolver
} from "@atcute/identity-resolver";
import { MemoryStore, OAuthClient } from "@atcute/oauth-node-client";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { route, signIn } from "../playwright";
import { startServer, type Server } from "../server";
import {
  createTerrarium,
  type Account,
  type EngineName,
  type Terrarium
} from "../terrarium";
import { sandboxPorts } from "./ports";
import { PROCESS_HOOK_MS } from "./hooks";

/**
 * A space type is declared in a lexicon its domain publishes, and a PDS looks the declaration up when an app asks for that type: for the title its consent screen shows, and for the collections it grants a scope that names none. The reference PDS won't grant a scope naming a type at all without it. So an app built on spaces can only ask for its real scopes in the sandbox if the sandbox publishes its lexicons as the network does: a `_lexicon` TXT record naming a DID, and the lexicon in that DID's repo.
 */

const ROOM = "dev.terrarium.test.room";
const NOTE = "dev.terrarium.test.note";
const HALL = "dev.terrarium.test.hall";
const REFERENCE_BUILT = existsSync(
  fileURLToPath(new URL("../../dist/reference-child.mjs", import.meta.url))
);
const CLI = fileURLToPath(new URL("../../dist/cli.mjs", import.meta.url));

/** A room of notes: what an app making rooms declares, as a lexicon of its domain's. Not annotated, so typed as a JSON import of its file would be, with `lexicon` a number: publishing it must need no cast. */
const ROOM_LEXICON = {
  lexicon: 1,
  id: ROOM,
  defs: {
    main: {
      type: "space",
      key: "any",
      title: "Reading rooms",
      collections: [NOTE]
    }
  }
};

/** Through the PDS's page as a person would, stopping at its consent screen to see what it shows: Cirrus asks for the password and consent on one page, the reference PDS on two. */
const consent: Record<
  EngineName,
  (page: Page, account: Account) => Promise<void>
> = {
  async cirrus(page, account) {
    await page.waitForURL((url) => url.origin === account.endpoint);
    await page.getByText("Reading rooms").first().waitFor();
    await signIn(page, account);
  },
  async reference(page, account) {
    await page.waitForURL((url) => url.origin === account.endpoint);
    await page.getByLabel("Password", { exact: true }).fill(account.password);
    await page.getByRole("button", { name: "Sign in" }).click();
    // It lists what the app asks for by kind, with each kind's details folded away.
    await page
      .getByRole("listitem")
      .filter({ hasText: "Spaces" })
      .getByRole("button", { name: "Expand details" })
      .click();
    await page.getByText("Reading rooms").first().waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Authorize" }).click();
    await page.waitForURL((url) => url.origin !== account.endpoint);
  }
};

/** A lexicon as a library types one, such as Valicon's `LexiconDoc`: an interface, so with no index signature. */
interface LibraryLexicon {
  readonly lexicon: 1;
  readonly id: string;
  readonly description?: string;
  readonly defs: Readonly<Record<string, unknown>>;
}

describe("lexicons published in the sandbox", () => {
  let terrarium: Terrarium;
  let browser: Browser;
  const members: Partial<Record<EngineName, Account>> = {};

  beforeAll(async () => {
    if (!REFERENCE_BUILT) {
      throw new Error(
        "dist/reference-child.mjs is missing: build with `vp pack` before testing the reference PDS."
      );
    }

    terrarium = await createTerrarium();
    // The app's own account publishes its domain's lexicons, as an app's developer would.
    await terrarium.createAccount({ name: "rooms" });
    await terrarium.publishLexicons("rooms", [ROOM_LEXICON]);
    members.cirrus = await terrarium.createAccount({ name: "alice" });
    members.reference = await terrarium.createAccount({
      name: "bob",
      engine: "reference"
    });
    browser = await chromium.launch();
  }, 120_000);

  afterAll(async () => {
    await browser.close();
    await terrarium.dispose();
  }, PROCESS_HOOK_MS);

  it("publishes a lexicon typed by a library's interface, with no cast", async () => {
    const hall: LibraryLexicon = {
      lexicon: 1,
      id: HALL,
      description: "A hall of rooms.",
      defs: {
        main: { type: "space", key: "any", title: "Halls", collections: [] }
      }
    };

    const published = await terrarium.publishLexicons("rooms", [hall]);

    expect(published.map(({ uri }) => uri.split("/").slice(-2))).toEqual([
      ["com.atproto.lexicon.schema", HALL]
    ]);
  });

  it.each<EngineName>(["cirrus", "reference"])(
    "lets an app on %s ask for a space type by name alone, shows its title, and grants the collections it declares",
    async (engine) => {
      const account = members[engine]!;
      const host = `rooms-${engine}.example.internal`;
      const origin = `https://${host}`;
      const sandboxFetch: typeof fetch = async (input, init) =>
        terrarium.fetch(new Request(input, init));
      const client = new OAuthClient({
        metadata: {
          client_id: `${origin}/client-metadata.json`,
          client_name: "Rooms",
          redirect_uris: [`${origin}/callback`],
          // Rooms it may make, and no collections named: the declaration says which.
          scope: `atproto space:${ROOM}?manage=create`
        },
        actorResolver: new LocalActorResolver({
          handleResolver: new WellKnownHandleResolver({ fetch: sandboxFetch }),
          didDocumentResolver: new CompositeDidDocumentResolver({
            methods: {
              plc: new PlcDidDocumentResolver({ fetch: sandboxFetch })
            }
          })
        }),
        stores: { sessions: new MemoryStore(), states: new MemoryStore() },
        fetch: sandboxFetch
      });

      terrarium.mount(host, async (request) => {
        const url = new URL(request.url);

        switch (url.pathname) {
          case "/client-metadata.json": {
            return Response.json(client.metadata);
          }
          case "/sign-in": {
            const { url: authorize } = await client.authorize({
              target: {
                type: "account",
                identifier: account.handle as `${string}.${string}`
              }
            });

            return Response.redirect(authorize.href, 302);
          }
          default: {
            const { session } = await client.callback(url.searchParams);

            return new Response(`Signed in as ${session.did}`);
          }
        }
      });

      const context = await browser.newContext();

      await route(context, terrarium);

      const page = await context.newPage();

      await page.goto(`${origin}/sign-in`);
      await consent[engine](page, account);

      await expect(page.locator("body").innerText()).resolves.toBe(
        `Signed in as ${account.did}`
      );

      const session = await client.restore(account.did);
      const call = async (method: string, body: unknown): Promise<Response> =>
        session.handle(`/xrpc/${method}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body)
        });
      const room = await call("com.atproto.space.createSpace", {
        spaceType: ROOM,
        policy: { $type: "com.atproto.memberspace.policy" }
      });

      expect({
        status: room.status,
        said: await room.clone().text()
      }).toMatchObject({
        status: 200
      });

      const { space } = (await room.json()) as { space: string };
      const write = async (collection: string): Promise<Response> =>
        call("com.atproto.space.createRecord", {
          space,
          repo: account.did,
          collection,
          record: { $type: collection, text: "in a room" }
        });
      const declared = await write(NOTE);
      const undeclared = await write("dev.terrarium.test.other");

      expect({
        status: declared.status,
        said: await declared.text()
      }).toMatchObject({ status: 200 });
      expect(undeclared.status).toBe(403);
      await context.close();
    },
    60_000
  );
});

// An app keeps its lexicons as files, one to a file and nested by NSID, which is what the command line publishes from.
describe("publishing lexicons from the command line", () => {
  let dir: string;
  let server: Server;

  beforeAll(async () => {
    if (!existsSync(CLI)) {
      throw new Error(`${CLI} is missing: build with \`vp pack\` first.`);
    }

    dir = await mkdtemp(join(tmpdir(), "terrarium-lexicons-"));
    server = await startServer(await sandboxPorts());
    await server.terrarium.createAccount({ name: "rooms" });
    await mkdir(join(dir, "dev", "terrarium", "test"), { recursive: true });
    await writeFile(
      join(dir, "dev", "terrarium", "test", "room.json"),
      JSON.stringify(ROOM_LEXICON)
    );
    // Not a lexicon, and not read as one.
    await writeFile(join(dir, "README.md"), "# Lexicons");
  }, PROCESS_HOOK_MS);

  afterAll(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }, PROCESS_HOOK_MS);

  it(
    "publishes every lexicon in a directory, through the control API",
    async () => {
      const { stdout } = await promisify(execFile)(process.execPath, [
        CLI,
        "lexicons",
        "rooms",
        dir,
        "--url",
        server.url
      ]);
      const rooms = server.terrarium.account("rooms");

      expect(JSON.parse(stdout)).toEqual([
        {
          uri: `at://${rooms?.did ?? ""}/com.atproto.lexicon.schema/${ROOM}`,
          cid: expect.any(String)
        }
      ]);
      await expect(
        (
          await server.terrarium.fetch(
            new Request(
              "https://mozilla.cloudflare-dns.com/dns-query?name=_lexicon.test.terrarium.dev&type=TXT"
            )
          )
        ).json()
      ).resolves.toMatchObject({
        Answer: [{ data: `"did=${rooms?.did ?? ""}"` }]
      });
      // It runs the CLI, a process of its own: up to six seconds to start with two suites running, past a test's default five.
    },
    PROCESS_HOOK_MS
  );

  it("refuses what isn't a lexicon, saying why", async () => {
    const refused = await fetch(`${server.url}/accounts/rooms/lexicons`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify([{ lexicon: 1, id: "room", defs: {} }])
    });

    expect(refused.status).toBe(400);
    await expect(refused.json()).resolves.toEqual({
      error: expect.stringContaining("A lexicon's id is an NSID")
    });
  });
});
