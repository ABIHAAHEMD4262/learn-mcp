import { bindings, defineConfig } from "cf/config";
// Importing the entry module (not just naming its path) lets `cf workers types` type its exports,
// which the tests call as exports.default.fetch.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Cloudflare CLI (cf) config for step 06, converted from step 05's wrangler.jsonc with `cf migrate`.
// Each step deploys as its own Worker, so earlier steps stay live while they are graded.
// The build runs through Cloudflare's Vite plugin (vite.config.ts), which also holds the zod alias.
export default defineConfig({
	worker: {
		name: "learn-mcp-step-06",
		// The day this step folder was created, in UTC. No nodejs_compat flag: from compatibility date
		// 2026-08-04 on, Node.js compatibility is on by default. Better Auth and the MCP handler use Node
		// APIs such as AsyncLocalStorage.
		compatibilityDate: "2026-12-10",
		entrypoint,
		// Serve on workers.dev, the URL BETTER_AUTH_URL names. Preview URLs are off: they live on a
		// different host, where token issuer and audience checks would fail and sign-in can't work.
		workersDev: true,
		previewUrls: false,
		// Turns on Workers Logs, so you can see each request in the Cloudflare dashboard.
		observability: {
			enabled: true,
		},
		env: {
			// Not secret: the Worker's public origin. Better Auth uses it as the token issuer, and
			// `${BETTER_AUTH_URL}/mcp` as the token audience. .dev.vars overrides it with
			// http://localhost:8787 for `npm run dev`.
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-06.abiha-dev.workers.dev"),
			// Secrets: only their names live here. You set each deployed value yourself with
			// `npx cf workers secrets update <NAME>` in your own terminal; locally they come from .dev.vars.
			// DATABASE_URL is temporary in step 06: it points at the step-06 branch until the server
			// moves to Hyperdrive, and is deleted then.
			BETTER_AUTH_SECRET: bindings.secret(),
			DATABASE_URL: bindings.secret(),
			// The auth database: Better Auth's users, sessions, companies, members, OAuth clients, signing
			// keys and rate-limit counters. D1 holds auth data only; business data lives in Neon.
			// Step 06's own database, never step 05's.
			// Schema changes are SQL files in migrations/, applied with
			// `npx cf d1 migrations apply <database-id> --dir migrations --local` (cf is remote by default).
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-06-auth",
				// From `npx cf d1 create --name learn-mcp-step-06-auth`. D1 ids are not secret.
				id: "49433359-e6f2-44e5-9c61-b05a50988e7d",
			}),
		},
	},
});
