import type { D1Migration } from "cloudflare:test";

// Bindings that exist only in tests (set in vitest.config.ts).
declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
      // step-12-dev as the owner, for test set-up only. The tools never see it.
      MIGRATION_DATABASE_URL: string;
      // step-12-dev as mcp_connector, for the tests that check the role and row-level security
      // straight at the database. The tools reach the same database through env.HYPERDRIVE.
      CONNECTOR_DATABASE_URL: string;
      // stockroom_enterprise on step-12-dev as the owner, for the routing tests' set-up only.
      ENTERPRISE_MIGRATION_DATABASE_URL: string;
    }
  }
}
