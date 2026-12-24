import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { terrarium } from "../../../vite";

/**
 * An app as a project has one: its server code reads alice's note from her PDS at the network's addresses. Its sandbox's ports are the spec's to choose, so two runs never meet.
 */

const port = Number(process.env["FIXTURE_PORT"]);

// As a plugin or framework that talks to whatever started it does, before the dev server is ready.
if (process.env["FIXTURE_SPEAKS"] !== undefined) {
  process.send?.({ type: "a plugin's own message" });
}

let asked = 0;

/** alice's note, and what the dev server's environment says. */
const note = async (): Promise<string> => {
  const did = await (
    await fetch("https://alice.test/.well-known/atproto-did")
  ).text();
  const { value } = (await (
    await fetch(
      `https://alice.terrarium.test/xrpc/com.atproto.repo.getRecord?repo=${did}&collection=dev.terrarium.test.note&rkey=hello`
    )
  ).json()) as { value: { text: string } };

  return JSON.stringify({
    text: value.text,
    vitest: process.env["VITEST"] ?? null,
    said: process.env["FIXTURE_SAID"] ?? null
  });
};

// What a dependency or a remote answer has a dev server print.
if (process.env["FIXTURE_PRINTS"] !== undefined) {
  process.stdout.write(process.env["FIXTURE_PRINTS"]);
}

export default defineConfig({
  // A run's own, so two at once don't share it.
  cacheDir: `node_modules/.vite-${String(port)}`,
  server: { host: "127.0.0.1", port: port + 40, strictPort: true },
  plugins: [
    terrarium({
      app: "notes.internal",
      // As a developer who shares what they work on has it, with a cloudflared that would say it was run.
      share: {
        cloudflared: [
          process.execPath,
          fileURLToPath(new URL("../cloudflared.js", import.meta.url))
        ]
      },
      dir: `node_modules/.terrarium-${String(port)}`,
      port,
      ports: {
        plc: port + 2,
        jetstream: port + 4,
        proxy: port + 6,
        pds: port + 20
      },
      accounts: {
        alice: {
          records: [
            {
              collection: "dev.terrarium.test.note",
              rkey: "hello",
              record: { text: "from the config" }
            }
          ]
        }
      }
    }),
    {
      name: "notes",
      configureServer({ middlewares }) {
        middlewares.use("/note", (_request, response) => {
          void (async (): Promise<void> => {
            response.end(await note());
            asked += 1;

            // Once the tests have begun: `ready` asks once before they do.
            if (process.env["FIXTURE_FAILS"] === "running" && asked === 2) {
              setTimeout(() => {
                throw new Error("the app fell over");
              });
            }
          })();
        });
      }
    }
  ]
});
