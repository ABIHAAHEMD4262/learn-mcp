import type { AuthInfo } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { toRole } from "../auth/companies";
import type { TenantContext, Tier } from "./context";

// The claims we read from a verified access token (requireMcpAuth has already checked the
// signature, issuer, audience and expiry).
type VerifiedClaims = { sub?: unknown; org_id?: unknown };

// Turns a verified token into the tenant context, or null when the token names no company or the
// user is not (or no longer) a member of it. The caller must answer null with a 403 and no data.
//
// One D1 query per request, never cached, reads both the membership (with the current role) and
// the company's tier. So a removed member or a demoted admin loses access on the very next call,
// and a company moved to another tier is routed there from the next call too.
export async function resolveTenant(claims: VerifiedClaims, requestId: string): Promise<TenantContext | null> {
  const userId = claims.sub;
  const orgId = claims.org_id;
  if (typeof userId !== "string" || typeof orgId !== "string" || !userId || !orgId) return null;

  const row = await env.AUTH_DB.prepare(
    `SELECT m."role" AS role, t."tier" AS tier
       FROM "member" m
       LEFT JOIN "tenants" t ON t."org_id" = m."organizationId"
      WHERE m."userId" = ? AND m."organizationId" = ?`,
  )
    .bind(userId, orgId)
    .first<{ role: string; tier: string | null }>();
  if (!row) return null;

  return { orgId, userId, role: toRole(row.role), tier: toTier(row.tier), requestId };
}

// No row in "tenants" means the shared tier. The table's CHECK allows only the two values, so
// anything else is a bug; treating it as shared keeps the company on row-level security.
function toTier(stored: string | null): Tier {
  return stored === "enterprise" ? "enterprise" : "shared";
}

// The MCP handler passes AuthInfo to the server factory; the tenant context rides in its `extra`.
export function tenantFromAuthInfo(authInfo: AuthInfo | undefined): TenantContext {
  const tenant = authInfo?.extra?.tenant as TenantContext | undefined;
  // index.ts only reaches the MCP handler after resolveTenant succeeded, so a missing context here
  // is a wiring bug. Failing loudly beats serving a request with no company.
  if (!tenant) throw new Error("No tenant context on this request.");
  return tenant;
}
