import type { AuthInfo } from "@modelcontextprotocol/server";
import { type Role, roleIn } from "./companies";

// The claims we read from a verified access token (the rest are checked by requireMcpAuth).
type VerifiedClaims = { sub?: unknown; org_id?: unknown };

// Who is calling: the one place that turns a verified access token into an identity.
//
// - userId comes from the token's `sub` claim.
// - orgId comes from the token's `org_id` claim: the company the user chose when they connected.
// - role is looked up in D1 on every request, never read from the token, so a removal or a
//   demotion counts from the very next call.
//
// Identity never comes from tool arguments: no tool, resource or prompt takes a user or company ID.

export type Caller = {
  userId: string;
  orgId: string;
  role: Role;
};

// Returns the caller for a verified token, or null when the token names no company or the user
// is no longer a member of that company. The caller must answer null with a 403 and no data.
export async function resolveCaller(claims: VerifiedClaims): Promise<Caller | null> {
  const userId = claims.sub;
  const orgId = claims.org_id;
  if (typeof userId !== "string" || typeof orgId !== "string" || !userId || !orgId) return null;
  const role = await roleIn(userId, orgId);
  return role ? { userId, orgId, role } : null;
}

// The MCP handler passes AuthInfo to the server factory; the caller rides in its `extra` field.
export function callerFromAuthInfo(authInfo: AuthInfo | undefined): Caller {
  const caller = authInfo?.extra?.caller as Caller | undefined;
  // index.ts only reaches the MCP handler after resolveCaller succeeded, so a missing caller here
  // is a wiring bug. Failing loudly beats serving a request with no identity.
  if (!caller) throw new Error("No verified caller on this request.");
  return caller;
}
