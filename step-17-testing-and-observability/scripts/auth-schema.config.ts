import { betterAuth } from "better-auth";
import { DatabaseSync } from "node:sqlite";
import { buildAuthOptions } from "../src/auth/options";

// Used only by Better Auth's CLI to write the D1 schema:
//   npx auth@1.7.29 generate --config scripts/auth-schema.config.ts --output migrations/0001_better_auth.sql
// The CLI can't reach D1, so it gets an empty in-memory SQLite database instead (D1 is SQLite,
// so the SQL is the same). It is never deployed, and the secret below is a placeholder,
// not a real one.
export const auth = betterAuth(
  buildAuthOptions({
    database: new DatabaseSync(":memory:"),
    baseURL: "http://localhost:8787",
    secret: "placeholder-for-schema-generation-only",
    // Schema generation never signs anyone in, so no membership lookups happen.
    companyIdsFor: async () => [],
  }),
);
