import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// The build for `cf dev`, `cf build` and `cf deploy`. The plugin reads cloudflare.config.ts.
export default defineConfig({
	plugins: [cloudflare()],
	resolve: {
		// Bundling fix, carried over from step 05. Better Auth imports zod as "zod" and loads some of
		// its code lazily, while the MCP SDK imports the same library as "zod/v4". Bundled separately,
		// the SDK's schemas could run before zod was ready and the Worker crashed on start ("ZodLazy is
		// not a constructor"). In zod 4 both names export the same API, so pointing "zod/v4" at "zod"
		// changes no behaviour, only the load order.
		alias: { "zod/v4": "zod" },
	},
});
