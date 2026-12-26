import type { AuthInfo } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { toRole } from "../auth/companies";
import type { TenantContext, Tier } from "./context";
import type { TenantEnvelope } from "./names";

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

// For background work (step 12): the same check, run again from the envelope a message carries. Null
// when the person is no longer a member. The role is today's, not the one they had when the work
// started. Call it right before each write, not once at the start.
export function recheckTenant(envelope: TenantEnvelope): Promise<TenantContext | null> {
  return resolveTenant({ sub: envelope.userId, org_id: envelope.orgId }, envelope.requestId);
}

// Which company, and so which database, background work belongs to. It says nothing about the
// person's rights: use recheckTenant for those.
export async function companyOf(envelope: TenantEnvelope): Promise<Pick<TenantContext, "orgId" | "tier">> {
  const tier = await env.AUTH_DB.prepare('SELECT "tier" FROM "tenants" WHERE "org_id" = ?').bind(envelope.orgId).first<string>("tier");
  return { orgId: envelope.orgId, tier: toTier(tier) };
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
