import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from "vite-plus/test";
import { startCfApp } from "../cf";
import { startCirrus } from "../engines/cirrus";
import { startWorkerHost } from "../engines/group-host-worker";
import { newKemKey, newKey } from "../keys";
import { createTerrarium, type Terrarium } from "../terrarium";
import { startWranglerApp } from "../wrangler";
import { cfProject } from "./cf-project";
import { PROCESS_HOOK_MS } from "./hooks";

/**
 * A sandbox is for never touching the network, and Miniflare, left to itself, asks Cloudflare what `request.cf` should say the first time it starts anywhere. It doesn't under `NODE_ENV=test`, which Vitest sets, so only a sandbox started otherwise, as `terrarium start` or a dev server starts one, made that request: these start as one of those would, on a machine Miniflare has never run on.
 */

describe("what Terrarium runs under Miniflare", () => {
  let cache: string;
  let terrarium: Terrarium;
  /** Every host anything in this process opened an HTTP connection to through undici, which both `fetch` and Miniflare do. */
  const connected = new Set<string>();
  const connecting = (message: unknown): void => {
    const { connectParams } = message as {
      connectParams: { hostname: string };
    };

    connected.add(connectParams.hostname);
  };

  beforeAll(async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("CLOUDFLARE_CF_FETCH_ENABLED", undefined);
    vi.stubEnv("CLOUDFLARE_CF_FETCH_PATH", undefined);
    subscribe("undici:client:beforeConnect", connecting);
    terrarium = await createTerrarium();
  }, PROCESS_HOOK_MS);

  // Each on a machine of its own, as far as Miniflare can tell: what one was answered would do for the next.
  beforeEach(async () => {
    connected.clear();
    cache = await mkdtemp(join(tmpdir(), "terrarium-offline-"));
    vi.stubEnv("MINIFLARE_CACHE_DIR", cache);
  });

  afterEach(async () => {
    await rm(cache, { recursive: true, force: true });
  });

  afterAll(async () => {
    unsubscribe("undici:client:beforeConnect", connecting);
    vi.unstubAllEnvs();
    await terrarium.dispose();
  }, PROCESS_HOOK_MS);

  /** That it was reached on this machine, which shows its connections are seen here, and that nothing else was. */
  const expectOffline = async (): Promise<void> => {
    expect([...connected]).toEqual(["127.0.0.1"]);
    await expect(readdir(cache)).resolves.toEqual([]);
  };

  it(
    "starts a Cirrus PDS without a request to the network",
    async () => {
      await using pds = await startCirrus({
        account: {
          did: "did:plc:alice",
          handle: "alice.test",
          hostname: "alice.terrarium.test",
          password: "password",
          signingKey: await newKey(),
          kemKey: await newKemKey()
        },
        outbound: async () => new Response(null, { status: 502 })
      });
      const response = await pds.fetch(
        new Request("https://alice.terrarium.test/xrpc/_health")
      );

      expect(response.status).toBe(200);
      await expectOffline();
    },
    PROCESS_HOOK_MS
  );

  it(
    "starts a group host that's a Worker without a request to the network",
    async () => {
      const host = await startWorkerHost(terrarium, {
        worker: {
          script: fileURLToPath(
            new URL("./fixtures/group-host/index.js", import.meta.url)
          ),
          compatibilityDate: "2026-09-01"
        },
        vars: {},
        what: "The group host",
        component: "host:groups",
        readyMs: PROCESS_HOOK_MS
      });

      try {
        const response = await host.fetch(
          new Request("https://groups.terrarium.test/")
        );

        expect(response.status).toBe(200);
        await expectOffline();
      } finally {
        await host.dispose();
      }
    },
    PROCESS_HOOK_MS
  );

  it("starts a Wrangler app without a request to the network", async () => {
    await using app = await startWranglerApp(terrarium, {
      config: fileURLToPath(
        new URL("./fixtures/app/wrangler.jsonc", import.meta.url)
      ),
      host: "app.example.internal"
    });
    const response = await terrarium.fetch(new Request(`${app.url}/env`));

    expect(response.status).toBe(200);
    await expectOffline();
  }, 120_000);

  it("starts a cf app without a request to the network", async () => {
    await using project = await cfProject();
    await using app = await startCfApp(terrarium, {
      project: project.path,
      host: "app.example.internal"
    });
    const response = await terrarium.fetch(new Request(`${app.url}/env`));

    expect(response.status).toBe(200);
    await expectOffline();
  }, 120_000);
});
