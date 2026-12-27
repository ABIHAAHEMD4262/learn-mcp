import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { bindings, defineConfig, exports, triggers } from "cf/config";
// Importing the entry module (not just naming its path) lets `cf workers types` type its exports,
// which the tests call as exports.default.fetch.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import { TENANT_DATABASES, withDatabase } from "./tenant-databases.ts";

// The connection string `cf dev` and the tests use in place of Hyperdrive: mcp_connector on the
// step-17-dev branch, from your git-ignored .dev.vars (or the environment). It is read here, when
// the config loads, so it is never written into this file or into git.
// Each tenant database (tenant-databases.ts) is the same string with its own database name, because
// they all live on the same branch and mcp_connector's password belongs to the branch.
function localConnectionString(binding: (typeof TENANT_DATABASES)[number]["binding"]): string | undefined {
	const file = path.join(import.meta.dirname, ".dev.vars");
	const base =
		process.env.CONNECTOR_DATABASE_URL ||
		(existsSync(file) ? parseEnv(readFileSync(file, "utf8")).CONNECTOR_DATABASE_URL : undefined);
	if (!base) return undefined;
	const database = TENANT_DATABASES.find((db) => db.binding === binding)?.database;
	return database ? withDatabase(base, database) : undefined;
}

// Cloudflare CLI (cf) config for step 17, copied from step 16 (step 06 converted step 05's wrangler.jsonc with `cf migrate`).
// Each step deploys as its own Worker, so earlier steps stay live while they are graded.
// The build runs through Cloudflare's Vite plugin (vite.config.ts), which also holds the zod alias.
export default defineConfig({
	worker: {
		name: "learn-mcp-step-17",
		// No nodejs_compat flag: from compatibility date
		// 2026-08-04 on, Node.js compatibility is on by default. Better Auth and the MCP handler use Node
		// APIs such as AsyncLocalStorage.
		// Not the day this folder was created (2026-12-26): the installed workerd, which runs the tests
		// and `cf dev`, supports dates up to 2026-12-17.
		compatibilityDate: "2026-12-17",
		entrypoint,
		// Serve on workers.dev, the URL BETTER_AUTH_URL names. Preview URLs are off: they live on a
		// different host, where token issuer and audience checks would fail and sign-in can't work.
		workersDev: true,
		previewUrls: false,
		// Turns on Workers Logs, so you can see each request in the Cloudflare dashboard.
		observability: {
			enabled: true,
			// Step 17: traces, with the spans of src/guard/trace.ts. Every request is kept, because this
			// server is small. A busy one would keep a part of them (headSamplingRate).
			traces: { enabled: true, headSamplingRate: 1 },
		},
		env: {
			// Not secret: the Worker's public origin. Better Auth uses it as the token issuer, and
			// `${BETTER_AUTH_URL}/mcp` as the token audience. .dev.vars overrides it with
			// http://localhost:8787 for `npm run dev`.
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-17.abiha-mcp-3.workers.dev"),
			// A secret: only its name lives here. You set the deployed value yourself with
			// `npx cf workers secrets update BETTER_AUTH_SECRET` in your own terminal; locally it
			// comes from .dev.vars.
			BETTER_AUTH_SECRET: bindings.secret(),
			// Seals the confirmations of destructive tools (src/confirm/). Its own secret, so it can be
			// changed without signing everyone out.
			CONFIRMATION_KEY: bindings.secret(),
			// The business database: Neon's step-17 branch as mcp_connector, through Hyperdrive. The
			// connection string (with its password) lives only in the Hyperdrive config at Cloudflare,
			// which you create yourself; the id below is not secret. Query caching is off for it: the
			// cache keys on the query text, not on the company set in the transaction, so a cached
			// answer for one company could be handed to another (book lesson 19.9). Step 05's
			// DATABASE_URL secret is gone: the deployed Worker holds no connection string at all.
			HYPERDRIVE: bindings.hyperdrive({
				// learn-mcp-step-17-db, from `npx cf hyperdrive create`. Hyperdrive ids are not secret.
				id: "59d05a0b48754136a9414c4eeec49059",
				dev: { connectionString: localConnectionString("HYPERDRIVE") },
			}),
			// The enterprise tier's own database (stockroom_enterprise, see tenant-databases.ts and
			// TENANCY.md): the same branch and the same mcp_connector role, another database. A company
			// whose row in D1's "tenants" table names this binding is routed here by src/tenant/router.ts.
			// Query caching is off here too.
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				// learn-mcp-step-17-enterprise-db, from `npx cf hyperdrive create`.
				id: "e2a23c598f474139b6a46d61716e2fe5",
				dev: { connectionString: localConnectionString("HYPERDRIVE_ENTERPRISE") },
			}),
			// Per-company settings cache (src/company/settings.ts), always under company-scoped keys such as
			// org:<orgId>:settings (tenantKey). Step 17's own namespace, learn-mcp-step-17-config. Locally
			// `cf dev` and the tests use a local KV; the deployed Worker uses this id.
			CONFIG: bindings.kv({
				// From `npx cf kv namespaces create --title learn-mcp-step-17-config`. KV ids are not secret.
				id: "c01164338add4835a0bb8ad615299bce",
			}),
			// Workers AI, for embeddings (src/search/embed.ts): bge-m3 turns a question or a policy rule
			// into 1,024 numbers. There is no local simulation of Workers AI, so `cf dev` calls the real
			// service with your Cloudflare login, and counts against the daily free allowance. The tests
			// never call it: vitest.config.ts turns remote bindings off and sets EMBEDDINGS=test.
			AI: bindings.ai(),
			// Which embedder to use: "bge-m3" (the real model, deployed) or "test" (the test embedder,
			// in the tests and CI). Not secret. .dev.vars can set EMBEDDINGS=test for `npm run dev`.
			EMBEDDINGS: bindings.text("bge-m3"),
			// The auth database: Better Auth's users, sessions, companies, members, OAuth clients, signing
			// keys and rate-limit counters, plus the "tenants" table (each company's tier and database),
			// which must be read before a Neon database can be chosen. Business data lives in Neon.
			// Step 17's own database, never step 16's.
			// Schema changes are SQL files in migrations/, applied with
			// `npx cf d1 migrations apply <database-id> --dir migrations --local` (cf is remote by default).
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-17-auth",
				// From `npx cf d1 create --name learn-mcp-step-17-auth`. D1 ids are not secret.
				id: "4e3bc310-ccb8-4641-b547-9b674c7cc8ef",
			}),
			// Step 11: one UserState Durable Object per user per company (src/state/), in this same
			// Worker. Only src/state/index.ts uses this binding.
			USER_STATE: bindings.durableObject({ worker: "learn-mcp-step-17", exportName: "UserState" }),
			// Step 15: one CompanyEvents Durable Object per company, with its event subscriptions. Only
			// src/state/index.ts uses this binding.
			COMPANY_EVENTS: bindings.durableObject({ worker: "learn-mcp-step-17", exportName: "CompanyEvents" }),
			// Step 15: the events queue. Saving an order puts a message here, and this same Worker later
			// calls the subscribers' apps. Only src/events/queue.ts uses this binding.
			EVENTS_QUEUE: bindings.queue({ name: "learn-mcp-step-17-events" }),
			// Step 12: the producer side of the import queue. bulk_import_orders puts batches of CSV rows
			// here and answers at once; this same Worker saves them later (triggers, below).
			// Made with `npx cf queues create --queue-name learn-mcp-step-17-order-imports`. The step number
			// is in the name because a queue has only one consumer: a later step sharing the name would
			// take this step's messages.
			ORDER_IMPORTS: bindings.queue({ name: "learn-mcp-step-17-order-imports" }),
			// Step 13: starts report runs and finds them again by ID. The Workflow is declared under
			// `exports` below. The deploy creates it, so there is nothing to make by hand first.
			SALES_REPORTS: bindings.workflow({
				name: "learn-mcp-step-17-generate-sales-report",
				worker: "learn-mcp-step-17",
				exportName: "GenerateSalesReport",
			}),
		},
		// Tells Cloudflare that UserState is a Durable Object class with SQLite storage, so a deploy
		// creates its namespace. Removing or renaming the class needs a new entry here, not just a code
		// change: the stored drafts belong to the class.
		exports: {
			UserState: exports.durableObject({ storage: "sqlite" }),
			CompanyEvents: exports.durableObject({ storage: "sqlite" }),
			// Step 13: the Workflow class (src/reports/workflow.ts). The step number is in the name because
			// a Workflow's name belongs to one Worker in the account.
			GenerateSalesReport: exports.workflow({ name: "learn-mcp-step-17-generate-sales-report" }),
		},
		// Step 12: the consumer side. Cloudflare calls this Worker's queue() handler with the messages.
		triggers: [
			triggers.queue({
				name: "learn-mcp-step-17-order-imports",
				// Up to 5 messages (5 x 50 rows) in one call. Enough to save trips, small enough that one
				// call stays short.
				maxBatchSize: 5,
				// Don't wait more than 5 seconds for a full batch, so a small import starts quickly.
				maxBatchTimeout: 5,
				// A message that fails is tried 3 more times, 30 seconds apart: long enough for a sleeping
				// or briefly unreachable database to come back.
				maxRetries: 3,
				retryDelay: 30,
				// At most 2 calls at once, so a big import can't flood Neon with connections, or keep
				// colliding with itself over the next order number.
				maxConcurrency: 2,
				// Where a message goes when its retries run out, instead of being deleted.
				deadLetterQueue: "learn-mcp-step-17-order-imports-dlq",
			}),
			// The dead-letter queue has a consumer too: it marks those rows failed, so the import still
			// finishes. A message usually lands here because the database was down, so it is tried for
			// longer: every 10 minutes for over 3 hours. After that it is deleted.
			triggers.queue({
				name: "learn-mcp-step-17-order-imports-dlq",
				maxBatchSize: 5,
				maxBatchTimeout: 5,
				maxRetries: 20,
				retryDelay: 600,
				maxConcurrency: 1,
			}),
			// Step 15: the consumer of the events queue (src/events/deliver.ts).
			triggers.queue({
				name: "learn-mcp-step-17-events",
				// Each message can be one call to someone else's app, which may take 5 seconds. They run
				// side by side, so keep the group small.
				maxBatchSize: 10,
				maxBatchTimeout: 1,
				// 5 tries in about 10 minutes. deliver.ts sets the wait before each one.
				maxRetries: 4,
				retryDelay: 15,
				maxConcurrency: 2,
				deadLetterQueue: "learn-mcp-step-17-events-dlq",
			}),
			// Every try failed: record that we gave up, so the subscription can move on.
			triggers.queue({
				name: "learn-mcp-step-17-events-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 5,
				retryDelay: 60,
				maxConcurrency: 1,
			}),
		],
	},
});
