import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Creates Better Auth's tables in the tests' local D1 (the same SQL you applied with
// `wrangler d1 migrations apply`). Already-applied migrations are skipped.
await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
