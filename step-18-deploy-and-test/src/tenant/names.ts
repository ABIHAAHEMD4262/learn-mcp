import type { TenantContext } from "./context";

// Tenant-scoped names. Every KV key, Durable Object name, cache entry and log field starts with
// the company, so two companies can never share an entry (book lesson 18.12). Always build names
// with these helpers, from the tenant context, never by hand and never from tool input.

// One part of a name: non-empty, and no ":" (the separator), so "a:b" + "c" can never be made to
// equal "a" + "b:c" and reach another entry.
function checkPart(part: string): string {
  if (part.length === 0) throw new Error("A tenant-scoped name part can't be empty.");
  if (part.includes(":")) throw new Error(`A tenant-scoped name part can't contain ":" (got "${part}").`);
  return part;
}

// A Workers KV key for this company: tenantKey(ctx, "settings") is "org:<orgId>:settings".
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("tenantKey needs at least one part after the company.");
  return ["org", checkPart(ctx.orgId), ...parts.map(checkPart)].join(":");
}

// A Durable Object name. Per user in a company by default ("org:<orgId>:user:<userId>"), for
// drafts and per-person limits; "company" gives one object for the whole company ("org:<orgId>"),
// for company-wide state such as a shared quota.
export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  scope: "user" | "company" = "user",
): string {
  const company = `org:${checkPart(ctx.orgId)}`;
  return scope === "company" ? company : `${company}:user:${checkPart(ctx.userId)}`;
}

// What every queue message, Workflow run, task and event carries (later steps). The handler
// re-checks the user's membership and role from this before it touches data, because the work can
// run long after the request that started it.
export type TenantEnvelope = {
  readonly orgId: string;
  readonly userId: string;
  readonly requestId: string;
};

// The envelope for work started by this request. The role and tier are left out on purpose:
// they must be read fresh when the work runs, never trusted from when it began.
export function tenantEnvelope(ctx: TenantContext): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
}
