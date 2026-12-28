import { defineWranglerConfig } from "wrangler/experimental-config";

/** What Wrangler, which `cf` hands this project's build to, needs told of it that `cloudflare.config.ts` has no place for. */
// oxlint-disable-next-line import/no-default-export -- Wrangler reads a config from its module's default export
export default defineWranglerConfig({ assetsDirectory: "public" });
