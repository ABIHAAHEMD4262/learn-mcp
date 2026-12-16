// Every Neon database this server keeps company data in, in one list (TENANCY.md).
//
// Read by the Worker's tenant router (src/tenant/router.ts), by cloudflare.config.ts (local
// connection strings) and by the database scripts (npm run db:migrate runs every migration on
// every database below). Adding a dedicated company's database means adding it here, adding its
// Hyperdrive binding in cloudflare.config.ts, and pointing its row in D1's "tenants" table at it.
//
// All of them live on the same Neon branch (step-09, or step-09-dev locally), so the owner and
// mcp_connector roles, and their passwords, are the same for each: only the database name changes.

export const TENANT_DATABASES = [
  // The shared tier: every company without its own database, kept apart by row-level security.
  { binding: "HYPERDRIVE", database: "neondb", tier: "shared" },
  // The enterprise tier: Stockroom's large retailer. A second database in the same Neon project,
  // so it does NOT get its own region or compute (see TENANCY.md).
  { binding: "HYPERDRIVE_ENTERPRISE", database: "stockroom_enterprise", tier: "enterprise" },
] as const;

export type TenantDatabase = (typeof TENANT_DATABASES)[number];
export type DatabaseBinding = TenantDatabase["binding"];

// The same connection string, pointing at another database on the same branch.
export function withDatabase(connectionString: string, database: string): string {
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  return url.toString();
}
