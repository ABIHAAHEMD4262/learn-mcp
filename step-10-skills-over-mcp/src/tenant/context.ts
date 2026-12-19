import type { Role } from "../auth/companies";

// The tenant context: who is calling, for which company, with which rights, on which tier.
// Resolved ONCE per request by resolveTenant (./resolve.ts), from the verified token plus a fresh
// read of D1, and handed to every tool, resource and prompt handler. It is never built from tool
// input: no tool, resource or prompt takes a company or user ID.
//
// - orgId: the company the token speaks for, chosen when the user connected. To work in another
//   company the user reconnects; nothing changes this for the life of the token.
// - userId: the person, from the token's `sub`.
// - role: the user's role in that company right now, read from D1 on this request. Membership
//   decides which company's data a call may touch; the role decides what it may do there.
// - tier: "shared" (shared tables with row-level security) or "enterprise" (the company's own
//   database). Only the tenant router may look at it; tools never branch on it.
// - requestId: one ID per request, for logs and for the envelope of any background work.

export type Tier = "shared" | "enterprise";

export type TenantContext = {
  readonly orgId: string;
  readonly userId: string;
  readonly role: Role;
  readonly tier: Tier;
  readonly requestId: string;
};

export type { Role };
