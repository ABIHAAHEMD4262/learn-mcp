import { env } from "cloudflare:workers";

// Reads company membership straight from Better Auth's member table in D1.
// Always fresh: nothing is cached, so removing a member or changing a role takes effect on the
// very next request. The table and column names come from migrations/0001_better_auth.sql.

export type Role = "admin" | "member";

export async function companyIdsFor(userId: string): Promise<string[]> {
  const { results } = await env.AUTH_DB.prepare('SELECT "organizationId" FROM "member" WHERE "userId" = ?')
    .bind(userId)
    .all<{ organizationId: string }>();
  return results.map((row) => row.organizationId);
}

export type CompanyMember = { name: string; email: string; role: Role; joinedAt: string };

// The people in one company, admins first, then by name. Capped, so a big company can't flood
// a model's context; the caller says when the list was cut.
export const MEMBER_LIST_LIMIT = 100;

export async function listMembers(orgId: string): Promise<CompanyMember[]> {
  const { results } = await env.AUTH_DB.prepare(
    `SELECT u."name" AS name, u."email" AS email, m."role" AS role, m."createdAt" AS joinedAt
       FROM "member" m JOIN "user" u ON u."id" = m."userId"
      WHERE m."organizationId" = ?
      ORDER BY m."role" = 'admin' DESC, u."name"
      LIMIT ?`,
  )
    .bind(orgId, MEMBER_LIST_LIMIT + 1)
    .all<{ name: string; email: string; role: string; joinedAt: string | number }>();
  return results.map((row) => ({
    name: row.name,
    email: row.email,
    role: toRole(row.role),
    joinedAt: new Date(row.joinedAt).toISOString(),
  }));
}

// Better Auth can store several roles as "admin,member". Anything that isn't plainly admin is
// treated as member, so an unexpected value never grants more than the least privilege.
function toRole(stored: string): Role {
  return stored.split(",").map((r) => r.trim()).includes("admin") ? "admin" : "member";
}

// The user's current role in one company, or null when they are not a member of it.
export async function roleIn(userId: string, orgId: string): Promise<Role | null> {
  const row = await env.AUTH_DB.prepare('SELECT "role" FROM "member" WHERE "userId" = ? AND "organizationId" = ?')
    .bind(userId, orgId)
    .first<{ role: string }>();
  return row ? toRole(row.role) : null;
}
