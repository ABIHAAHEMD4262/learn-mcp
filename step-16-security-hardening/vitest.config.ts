import { existsSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { parseEnv } from "node:util";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { withDatabase } from "./tenant-databases.ts";

// The sales tools need a real Postgres, so their tests run against your Neon dev branch, with
// the strings in .dev.vars (or in the environment):
// - CONNECTOR_DATABASE_URL, mcp_connector: what the tools use, exactly as the deployed Worker does
//   through Hyperdrive. cloudflare.config.ts points the HYPERDRIVE binding at it, and the tests that
//   check the role itself get it as a binding of the same name.
// - MIGRATION_DATABASE_URL, the owner: only for test set-up, which adds a small fake second company
//   and a throwaway table, and removes both when the tests end.
// The step-16 branch's string is never passed to the tests.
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
        // No remote bindings in tests: the AI binding is never called, so the tests and CI need no
        // network and no Cloudflare login. EMBEDDINGS=test (below) selects the test embedder.
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Test-only auth values, so the auth tests never need your .dev.vars. The URL matches
            // the http://localhost/mcp the tests call, which makes it the tokens' audience.
            BETTER_AUTH_URL: "http://localhost",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            CONFIRMATION_KEY: "test-only-confirmation-key-not-used-anywhere-else",
            // The test embedder (src/search/test-embedder.ts) instead of bge-m3.
            EMBEDDINGS: "test",
            // Your Neon dev branch (see devVar above).
            CONNECTOR_DATABASE_URL: devVar("CONNECTOR_DATABASE_URL"),
            MIGRATION_DATABASE_URL: devVar("MIGRATION_DATABASE_URL"),
            // The enterprise tier's own database on the same branch, as the owner (tenant-databases.ts).
            ENTERPRISE_MIGRATION_DATABASE_URL: devVar("MIGRATION_DATABASE_URL")
              ? withDatabase(devVar("MIGRATION_DATABASE_URL"), "stockroom_enterprise")
              : "",
          },
        },
      }),
    ],
    // The same zod alias as vite.config.ts, so the tests load the Worker exactly as the build does.
    resolve: { alias: { "zod/v4": "zod" } },
    test: {
      setupFiles: ["./test/apply-migrations.ts"],
      // Two test files at a time. Each one opens its own connections to Neon, and when many open at
      // once from one computer, some never get through and their tests fail for no real reason.
      maxWorkers: 2,
      // Locally there is no Hyperdrive pool: every tool call opens a fresh TLS connection to Neon,
      // and a test that calls every tool with every argument makes dozens of them. 5 s (the default)
      // is too short for that; the deployed Worker, pooled by Hyperdrive, is much faster.
      testTimeout: 60_000,
      // The same for set-up and clean-up (beforeAll, afterAll), which write test companies to Neon. The
      // default is 10 s, and a Neon branch that has gone to sleep can need longer for its first query.
      hookTimeout: 60_000,
      // pg is CommonJS (require("./client") inside), which the Workers test runtime can't load file
      // by file. Pre-bundling it into one ES module, as the real build does, fixes that. Node's own
      // modules (net, tls, events...) stay outside the bundle: the Workers runtime provides them.
      deps: {
        optimizer: {
          ssr: {
            enabled: true,
            include: ["pg"],
            rolldownOptions: { external: [...builtinModules, ...builtinModules.map((m) => `node:${m}`)] },
          },
        },
      },
    },
  };
});
