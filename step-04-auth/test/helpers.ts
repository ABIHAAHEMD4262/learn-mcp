import { env } from "cloudflare:workers";
import { auth } from "../src/auth/auth";
import { companyIdsFor } from "../src/auth/companies";

// Shared by the test files: make users and sign access tokens the way our auth server does.
// Tokens are signed with the server's own key (Better Auth's JWT plugin, key kept in the test D1),
// so /mcp verifies them exactly as it verifies a real token from Claude or ChatGPT.

export const MCP_URL = "http://localhost/mcp";
export const ISSUER = "http://localhost/api/auth";

export type TestUser = { userId: string; orgId: string };

// Signs up a user through Better Auth (which also creates their personal company) and returns
// their IDs. Server-side auth.api calls skip the sign-up rate limit, so tests can make many users.
export async function createUser(label: string): Promise<TestUser> {
  const email = `${label.toLowerCase().replace(/\W+/g, "-")}-${crypto.randomUUID().slice(0, 8)}@example.test`;
  const { user } = await auth.api.signUpEmail({ body: { name: label, email, password: "correct-horse-battery" } });
  const [orgId] = await companyIdsFor(user.id);
  if (!orgId) throw new Error(`Sign-up created no personal company for ${email}`);
  return { userId: user.id, orgId };
}

// Signs an access token. The defaults are what a real token for /mcp carries; a test overrides
// one claim at a time (audience, issuer, expiry, company) to prove each check.
export async function mintToken(claims: Record<string, unknown>): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const { token } = await auth.api.signJWT({
    body: {
      payload: { iss: ISSUER, aud: MCP_URL, azp: "test-client", scope: "openid", iat: now, exp: now + 300, ...claims },
    },
  });
  return token;
}

// Adds an existing user to another company with the given role, by writing the member row
// directly (an admin inviting someone does the same thing through Better Auth's organization API).
export async function addMember(userId: string, orgId: string, role: "admin" | "member"): Promise<void> {
  await env.AUTH_DB.prepare(
    'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
  )
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}

export function tokenFor(user: TestUser): Promise<string> {
  return mintToken({ sub: user.userId, org_id: user.orgId });
}
