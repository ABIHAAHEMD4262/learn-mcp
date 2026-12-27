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
export function toRole(stored: string): Role {
  return stored.split(",").map((r) => r.trim()).includes("admin") ? "admin" : "member";
}

export type MyCompany = { id: string; name: string; role: Role };

// Every company a user belongs to, with their role in each, by name. Read fresh from D1.
export async function companiesFor(userId: string): Promise<MyCompany[]> {
  const { results } = await env.AUTH_DB.prepare(
    `SELECT o."id" AS id, o."name" AS name, m."role" AS role
       FROM "member" m JOIN "organization" o ON o."id" = m."organizationId"
      WHERE m."userId" = ?
      ORDER BY o."name"`,
  )
    .bind(userId)
    .all<{ id: string; name: string; role: string }>();
  return results.map((row) => ({ id: row.id, name: row.name, role: toRole(row.role) }));
}

// One person in one company, found by email (case-insensitive), or null.
export async function memberByEmail(orgId: string, email: string): Promise<{ memberId: string; userId: string; role: Role } | null> {
  const row = await env.AUTH_DB.prepare(
    `SELECT m."id" AS memberId, m."userId" AS userId, m."role" AS role
       FROM "member" m JOIN "user" u ON u."id" = m."userId"
      WHERE m."organizationId" = ? AND lower(u."email") = lower(?)`,
  )
    .bind(orgId, email)
    .first<{ memberId: string; userId: string; role: string }>();
  return row ? { memberId: row.memberId, userId: row.userId, role: toRole(row.role) } : null;
}

export async function adminCount(orgId: string): Promise<number> {
  const row = await env.AUTH_DB.prepare(`SELECT "role" AS role FROM "member" WHERE "organizationId" = ?`)
    .bind(orgId)
    .all<{ role: string }>();
  return row.results.filter((r) => toRole(r.role) === "admin").length;
}
