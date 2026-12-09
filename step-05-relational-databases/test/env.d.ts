import type { D1Migration } from "cloudflare:test";

// Bindings that exist only in tests (set in vitest.config.ts).
declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
      // step-05-dev as the owner, for test set-up only. The tools never see it.
      MIGRATION_DATABASE_URL: string;
    }
  }
}
