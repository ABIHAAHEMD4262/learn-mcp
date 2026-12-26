import { env, exports } from "cloudflare:workers";
import { afterAll, describe, expect, it } from "vitest";
import { auth } from "../src/auth/auth";
import { settingsKey } from "../src/company/settings";
import { type Reply, addMember, asTenant, call, callAndConfirm, createUser, mintToken, tokenFor } from "./helpers";

// Step 07, prompt 5: the company tools. list_my_companies, get/update_company_settings (cached
// in KV under org:<orgId>:settings), and the admin-only invite_member and remove_member.
//
// The settings tests use step-16-dev (company_settings, db/migrations/0009); the rest use only the
// tests' local D1. Every company here is made for the test, and its settings row is removed after.

const made: string[] = [];
afterAll(async () => {
  if (!env.MIGRATION_DATABASE_URL) return;
  for (const orgId of made) {
    await asTenant(env.MIGRATION_DATABASE_URL, orgId, [["DELETE FROM company_settings WHERE org_id = $1", [orgId]]]);
  }
});

// An admin (who signed up, so admin of their own company) and a member of that same company.
async function companyWithMember(label: string) {
  const admin = await createUser(`${label} Admin`);
  const member = await createUser(`${label} Member`);
  await addMember(member.userId, admin.orgId, "member");
  made.push(admin.orgId);
  return {
    admin,
    member,
    adminToken: await tokenFor(admin),
    memberToken: await mintToken({ sub: member.userId, org_id: admin.orgId }),
  };
}

function ok(reply: Reply): Record<string, unknown> {
  expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
  expect(reply.result?.isError, JSON.stringify(reply.result?.content)).toBeFalsy();
  return reply.result?.structuredContent ?? {};
}

function refused(reply: Reply): string {
  const text = JSON.stringify(reply.result?.content ?? reply.error);
  expect(reply.result?.isError ?? Boolean(reply.error), text).toBe(true);
  expect(reply.result?.structuredContent).toBeUndefined();
  return text;
}

async function emailOf(userId: string): Promise<string> {
  const row = await env.AUTH_DB.prepare('SELECT "email" FROM "user" WHERE "id" = ?').bind(userId).first<{ email: string }>();
  return row!.email;
}

describe("list_my_companies", () => {
  it("lists every company the user is in, marks this connection's, and says how to switch", async () => {
    const { admin, member, memberToken } = await companyWithMember("Lister");
    const result = ok(await call(memberToken, "list_my_companies"));
    const companies = result.companies as { name: string; role: string; current: boolean }[];
    expect(companies).toHaveLength(2); // their own personal company, and the admin's
    expect(companies.filter((c) => c.current)).toEqual([{ name: "Lister Admin's company", role: "member", current: true }]);
    expect(String(result.howToSwitch)).toMatch(/reconnect|connect it again/i);
    // Only names and roles: no company IDs for the model to pass anywhere.
    expect(JSON.stringify(result)).not.toContain(admin.orgId);
    expect(JSON.stringify(result)).not.toContain(member.orgId);
  });
});

describe("company settings", () => {
  it("a new company gets the defaults, and the read is cached in KV under its own key", async () => {
    const { admin, adminToken } = await companyWithMember("Defaults");
    expect(ok(await call(adminToken, "get_company_settings"))).toMatchObject({ currency: "USD", fiscalYearStartMonth: 1, salesThreshold: 1000 });
    expect(settingsKey(admin)).toBe(`org:${admin.orgId}:settings`);
    expect(await env.CONFIG.get(settingsKey(admin), "json")).toMatchObject({ currency: "USD" });
  });

  it("a member can read but not change them: a clear 403-style error, and nothing changes", async () => {
    const { memberToken } = await companyWithMember("ReadOnly");
    ok(await call(memberToken, "get_company_settings"));
    expect(refused(await callAndConfirm(memberToken, "update_company_settings", { currency: "EUR" }))).toMatch(/Forbidden: only company admins/);
    expect(ok(await call(memberToken, "get_company_settings"))).toMatchObject({ currency: "USD" });
  });

  it("an admin's change is saved, clears the cache, and the next read shows it", async () => {
    const { admin, adminToken, memberToken } = await companyWithMember("Changer");
    ok(await call(memberToken, "get_company_settings")); // fills the cache with the defaults
    const saved = ok(await callAndConfirm(adminToken, "update_company_settings", { currency: "pkr", salesThreshold: 50000 }));
    expect(saved).toMatchObject({ currency: "PKR", fiscalYearStartMonth: 1, salesThreshold: 50000 });
    expect(await env.CONFIG.get(settingsKey(admin))).toBeNull();
    expect(ok(await call(memberToken, "get_company_settings"))).toMatchObject({ currency: "PKR", salesThreshold: 50000 });

    // A later partial change keeps the other values.
    expect(ok(await callAndConfirm(adminToken, "update_company_settings", { fiscalYearStartMonth: 7 }))).toMatchObject({
      currency: "PKR",
      fiscalYearStartMonth: 7,
      salesThreshold: 50000,
    });
  });

  it("one company's settings never show up in another's", async () => {
    const a = await companyWithMember("SettingsA");
    const b = await companyWithMember("SettingsB");
    ok(await callAndConfirm(a.adminToken, "update_company_settings", { currency: "EUR" }));
    expect(ok(await call(b.adminToken, "get_company_settings"))).toMatchObject({ currency: "USD" });
    expect(await env.CONFIG.get(`org:${b.admin.orgId}:settings`, "json")).toMatchObject({ currency: "USD" });
  });

  it("refuses bad values with an error the model can fix", async () => {
    const { adminToken } = await companyWithMember("BadValues");
    for (const args of [{}, { currency: "US" }, { fiscalYearStartMonth: 13 }, { salesThreshold: -1 }]) {
      refused(await callAndConfirm(adminToken, "update_company_settings", args));
    }
  });
});

describe("invite_member", () => {
  it("a member is refused", async () => {
    const { memberToken } = await companyWithMember("NoInvite");
    expect(refused(await callAndConfirm(memberToken, "invite_member", { email: "new@example.test" }))).toMatch(/Forbidden: only company admins/);
  });

  it("an admin's invitation is for their own company, pending, and comes with a link", async () => {
    const { admin, adminToken } = await companyWithMember("Inviter");
    const result = ok(await callAndConfirm(adminToken, "invite_member", { email: "New.Person@Example.test", role: "admin" }));
    expect(result).toMatchObject({ email: "new.person@example.test", role: "admin" });
    expect(String(result.acceptUrl)).toMatch(/^http:\/\/localhost\/accept-invitation\?id=/);
    const row = await env.AUTH_DB.prepare('SELECT "organizationId" AS org, "status", "role", "inviterId" FROM "invitation" WHERE "email" = ?')
      .bind("new.person@example.test")
      .first<{ org: string; status: string; role: string; inviterId: string }>();
    expect(row).toEqual({ org: admin.orgId, status: "pending", role: "admin", inviterId: admin.userId });
  });

  it("refuses to invite someone who is already a member", async () => {
    const { member, adminToken } = await companyWithMember("Already");
    expect(refused(await callAndConfirm(adminToken, "invite_member", { email: await emailOf(member.userId) }))).toMatch(/already a member/);
  });

  it("the invited email can accept and lands in the company with the invited role; another email can't", async () => {
    const { admin, adminToken } = await companyWithMember("Joiner");
    const email = `joiner-${crypto.randomUUID().slice(0, 8)}@example.test`;
    const { acceptUrl } = ok(await callAndConfirm(adminToken, "invite_member", { email, role: "member" })) as { acceptUrl: string };
    const invitationId = new URL(acceptUrl).searchParams.get("id")!;

    const sessionFor = async (address: string) => {
      const { headers } = await auth.api.signUpEmail({ body: { name: address, email: address, password: "correct-horse-battery" }, returnHeaders: true });
      return new Headers({ cookie: headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") });
    };

    // Someone else, signed in with a different email, can't use the link.
    const stranger = await sessionFor(`stranger-${crypto.randomUUID().slice(0, 8)}@example.test`);
    await expect(auth.api.acceptInvitation({ body: { invitationId }, headers: stranger })).rejects.toThrow();

    const invitee = await sessionFor(email);
    await auth.api.acceptInvitation({ body: { invitationId }, headers: invitee });
    const joined = await env.AUTH_DB.prepare(
      `SELECT m."role" AS role FROM "member" m JOIN "user" u ON u."id" = m."userId" WHERE m."organizationId" = ? AND u."email" = ?`,
    )
      .bind(admin.orgId, email)
      .first<{ role: string }>();
    expect(joined).toEqual({ role: "member" });
  });

  it("serves the accept page with the same strict headers as the sign-in pages", async () => {
    const response = await exports.default.fetch(new Request("http://localhost/accept-invitation?id=x", { headers: { Host: "localhost" } }));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });
});

describe("remove_member", () => {
  it("a member is refused", async () => {
    const { admin, memberToken } = await companyWithMember("NoRemove");
    expect(refused(await callAndConfirm(memberToken, "remove_member", { email: await emailOf(admin.userId) }))).toMatch(/Forbidden: only company admins/);
  });

  it("an admin removes a member, who loses access on their very next call", async () => {
    const { member, adminToken, memberToken } = await companyWithMember("Removal");
    ok(await call(memberToken, "list_my_companies"));
    expect(ok(await callAndConfirm(adminToken, "remove_member", { email: await emailOf(member.userId) }))).toMatchObject({ role: "member" });

    const after = await exports.default.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          Host: "localhost",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "tools/list",
          Authorization: `Bearer ${memberToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
              "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
            },
          },
        }),
      }),
    );
    expect(after.status).toBe(403);
  });

  it("an admin can't remove themselves, someone outside the company, or an unknown email", async () => {
    const { admin, adminToken } = await companyWithMember("Guard");
    const outsider = await createUser("Outsider");
    expect(refused(await callAndConfirm(adminToken, "remove_member", { email: await emailOf(admin.userId) }))).toMatch(/can't remove yourself/);
    expect(refused(await callAndConfirm(adminToken, "remove_member", { email: await emailOf(outsider.userId) }))).toMatch(/No one with the email/);
    // The outsider is still in their own company.
    const still = await env.AUTH_DB.prepare('SELECT count(*) AS n FROM "member" WHERE "userId" = ?').bind(outsider.userId).first<{ n: number }>();
    expect(still?.n).toBe(1);
  });

  it("removing a member of another company by email is impossible: only the caller's company is searched", async () => {
    const a = await companyWithMember("RemoveA");
    const b = await companyWithMember("RemoveB");
    expect(refused(await callAndConfirm(a.adminToken, "remove_member", { email: await emailOf(b.member.userId) }))).toMatch(/No one with the email/);
    ok(await call(b.memberToken, "list_my_companies"));
  });
});

