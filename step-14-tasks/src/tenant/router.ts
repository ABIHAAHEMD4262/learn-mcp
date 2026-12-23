import { env } from "cloudflare:workers";
import { type DatabaseBinding, TENANT_DATABASES } from "../../tenant-databases";
import type { TenantContext } from "./context";

// The tenant router: the ONE place that turns a tenant context into a database connection
// (book lesson 19.11, TENANCY.md). Tools never call it and never see the tier: they call
// forTenant (src/db/database.ts), which asks the router where this company's data lives.
//
// - shared tier: the shared database, through HYPERDRIVE. Row-level security keeps companies apart.
// - enterprise tier: the company's own database, through the Hyperdrive binding its row in D1's
//   "tenants" table names. Only bindings listed in tenant-databases.ts are accepted, so a bad row
//   can never point a company at a binding that isn't a tenant database.
//
// Each binding's connection string is made by Hyperdrive for this request and holds no password
// of ours. Locally, cloudflare.config.ts points each binding at the same database on step-14-dev.

// The Worker's binding for each tenant database. Typed, so adding a database to
// tenant-databases.ts without adding its binding to cloudflare.config.ts fails the typecheck.
const BINDINGS: Record<DatabaseBinding, () => Hyperdrive> = {
  HYPERDRIVE: () => env.HYPERDRIVE,
  HYPERDRIVE_ENTERPRISE: () => env.HYPERDRIVE_ENTERPRISE,
};

// Thrown when a company's routing is broken (for example an enterprise row naming an unknown
// binding). The tool turns it into a plain "data unavailable" error; no other company's
// database is ever used as a fallback.
export class TenantRoutingError extends Error {}

function isTenantBinding(name: string): name is DatabaseBinding {
  return TENANT_DATABASES.some((db) => db.binding === name);
}

// Which binding serves this company. Shared companies never touch D1 again here; an enterprise
// company's binding is read fresh from D1, so moving a company takes effect on the next call.
export async function bindingFor(ctx: Pick<TenantContext, "orgId" | "tier">): Promise<DatabaseBinding> {
  if (ctx.tier === "shared") return "HYPERDRIVE";
  const row = await env.AUTH_DB.prepare('SELECT "database_binding" AS binding FROM "tenants" WHERE "org_id" = ? AND "tier" = \'enterprise\'')
    .bind(ctx.orgId)
    .first<{ binding: string | null }>();
  const name = row?.binding ?? "";
  if (!isTenantBinding(name) || name === "HYPERDRIVE") {
    throw new TenantRoutingError(`No dedicated database is configured for company ${ctx.orgId}.`);
  }
  return name;
}

export async function connectionStringFor(ctx: Pick<TenantContext, "orgId" | "tier">): Promise<string> {
  return BINDINGS[await bindingFor(ctx)]().connectionString;
}
