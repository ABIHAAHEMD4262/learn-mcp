import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The sales tools need a real Postgres, so their tests run against your Neon dev branch, with
// the strings in .dev.vars (or in the environment):
// - DATABASE_URL, mcp_reader: what the tools use, exactly as the deployed Worker does.
// - MIGRATION_DATABASE_URL, the owner: only for test set-up, which adds a small fake second company
//   and a throwaway table, and removes both when the tests end.
// The step-06 branch's string is never passed to the tests.
function devVar(name: string): string {
  if (process.env[name]) return process.env[name];
  const file = path.join(import.meta.dirname, ".dev.vars");
  return existsSync(file) ? (parseEnv(readFileSync(file, "utf8"))[name] ?? "") : "";
}

// Runs the tests inside the Workers runtime (workerd), using the same
// cloudflare.config.ts as `cf dev` and `cf deploy` (config: true finds it).
export default defineConfig(async () => {
  // The auth schema, applied to the tests' local D1 before each test file (test/apply-migrations.ts).
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));

  return {
    plugins: [
      cloudflareTest({
        config: true,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Test-only auth values, so the auth tests never need your .dev.vars. The URL matches
            // the http://localhost/mcp the tests call, which makes it the tokens' audience.
            BETTER_AUTH_URL: "http://localhost",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            // Your Neon dev branch (see devVar above).
            DATABASE_URL: devVar("DATABASE_URL"),
            MIGRATION_DATABASE_URL: devVar("MIGRATION_DATABASE_URL"),
          },
        },
      }),
    ],
    // The same zod alias as vite.config.ts, so the tests load the Worker exactly as the build does.
    resolve: { alias: { "zod/v4": "zod" } },
    test: { setupFiles: ["./test/apply-migrations.ts"] },
  };
});
