import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { type TenantContext, resolveTenant, tenantEnvelope, tenantKey, tenantObjectName } from "../src/tenant";
import { addMember, call, createUser, mintToken, rpc, tokenFor } from "./helpers";

// Step 07, prompt 3: the tenant module. One tenant context per request, from the verified token
// and a fresh read of D1; tenant-scoped names; and the envelope for background work.
// None of these tests need Neon: they use only the tests' local D1.

const ctx: TenantContext = { orgId: "orgA", userId: "userA", role: "member", tier: "shared", requestId: "req-1" };

async function setRole(userId: string, orgId: string, role: "admin" | "member"): Promise<void> {
  await env.AUTH_DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?')
    .bind(role, userId, orgId)
    .run();
}

async function setTier(orgId: string, tier: "shared" | "enterprise", binding: string | null): Promise<void> {
  await env.AUTH_DB.prepare(
    'INSERT INTO "tenants" ("org_id", "tier", "database_binding") VALUES (?, ?, ?) ON CONFLICT ("org_id") DO UPDATE SET "tier" = excluded."tier", "database_binding" = excluded."database_binding"',
  )
    .bind(orgId, tier, binding)
    .run();
}

describe("tenantKey: KV keys start with the company", () => {
  it("builds org:<orgId>:<parts>", () => {
    expect(tenantKey(ctx, "settings")).toBe("org:orgA:settings");
    expect(tenantKey(ctx, "cache", "summary", "2026-12")).toBe("org:orgA:cache:summary:2026-12");
  });

  it("gives two companies different keys for the same thing", () => {
    expect(tenantKey({ orgId: "orgA" }, "settings")).not.toBe(tenantKey({ orgId: "orgB" }, "settings"));
  });

  it("refuses a part with the separator, so no key can be made to reach another company's entry", () => {
    expect(() => tenantKey(ctx, "x:org:orgB:settings")).toThrow();
    expect(() => tenantKey({ orgId: "orgA:org:orgB" }, "settings")).toThrow();
  });

  it("refuses empty parts, and a key with nothing after the company", () => {
    expect(() => tenantKey(ctx, "")).toThrow();
    expect(() => tenantKey(ctx)).toThrow();
  });
});

describe("tenantObjectName: Durable Object names start with the company", () => {
  it("names a per-user object org:<orgId>:user:<userId> by default", () => {
    expect(tenantObjectName(ctx)).toBe("org:orgA:user:userA");
  });

  it("names a company-wide object org:<orgId>", () => {
    expect(tenantObjectName(ctx, "company")).toBe("org:orgA");
  });

  it("gives the same person different objects in different companies", () => {
    expect(tenantObjectName({ orgId: "orgA", userId: "u" })).not.toBe(tenantObjectName({ orgId: "orgB", userId: "u" }));
  });

  it("refuses IDs with the separator", () => {
    expect(() => tenantObjectName({ orgId: "orgA", userId: "u:x" })).toThrow();
  });
});

describe("tenantEnvelope: what background work carries", () => {
  it("carries exactly the company, the user and the request ID", () => {
    expect(tenantEnvelope({ ...ctx, role: "admin", tier: "enterprise" })).toStrictEqual({
      orgId: "orgA",
      userId: "userA",
      requestId: "req-1",
    });
  });

  it("leaves out the role and tier, which must be read fresh when the work runs", () => {
    const envelope = tenantEnvelope({ ...ctx, role: "admin" });
    expect(envelope).not.toHaveProperty("role");
    expect(envelope).not.toHaveProperty("tier");
  });
});

describe("resolveTenant: one tenant context per request", () => {
  it("resolves company, user, current role, tier and request ID for a member", async () => {
    const user = await createUser("Resolve");
    expect(await resolveTenant({ sub: user.userId, org_id: user.orgId }, "req-2")).toStrictEqual({
      orgId: user.orgId,
      userId: user.userId,
      role: "admin", // sign-up makes the user admin of their personal company
      tier: "shared", // no row in "tenants" means shared
      requestId: "req-2",
    });
  });

  it("reads the tier from the tenants table", async () => {
    const user = await createUser("Enterprise");
    await setTier(user.orgId, "enterprise", "HYPERDRIVE_ENTERPRISE");
    expect((await resolveTenant({ sub: user.userId, org_id: user.orgId }, "r"))?.tier).toBe("enterprise");
  });

  it("returns null for a company the user doesn't belong to", async () => {
    const alice = await createUser("Alice Resolve");
    const bob = await createUser("Bob Resolve");
    expect(await resolveTenant({ sub: alice.userId, org_id: bob.orgId }, "r")).toBeNull();
  });

  it("returns null when the token has no company or no user", async () => {
    const user = await createUser("Partial");
    expect(await resolveTenant({ sub: user.userId }, "r")).toBeNull();
    expect(await resolveTenant({ org_id: user.orgId }, "r")).toBeNull();
    expect(await resolveTenant({ sub: user.userId, org_id: 42 }, "r")).toBeNull();
  });

  it("the tenants table refuses a shared company with a database, or an enterprise one without", async () => {
    const user = await createUser("Check");
    await expect(setTier(user.orgId, "shared", "HYPERDRIVE_X")).rejects.toThrow();
    await expect(setTier(user.orgId, "enterprise", null)).rejects.toThrow();
  });
});

describe("negative: rights change on the very next call", () => {
  it("a removed member's still-valid token gets 403 and no data on the next tool call", async () => {
    const admin = await createUser("Remover");
    const member = await createUser("To Be Removed");
    await addMember(member.userId, admin.orgId, "member");
    const token = await mintToken({ sub: member.userId, org_id: admin.orgId });
    expect((await call(token, "describe_schema")).result).toBeDefined();

    await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?')
      .bind(member.userId, admin.orgId)
      .run();

    // rpc fails the test on any status but 200, so call /mcp directly to see the 403.
    const response = await exports.default.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          Host: "localhost",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "tools/call",
          "Mcp-Name": "describe_schema",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "describe_schema",
            arguments: {},
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
              "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
            },
          },
        }),
      }),
    );
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain('"result"');
  });

  it("a demoted admin is refused an admin tool on the next call, with the same token", async () => {
    const user = await createUser("Demoted");
    const token = await tokenFor(user);
    const before = await call(token, "list_company_members");
    expect(before.result?.isError).toBeFalsy();

    await setRole(user.userId, user.orgId, "member");

    const after = await call(token, "list_company_members");
    expect(after.result?.isError).toBe(true);
    expect(after.result?.content?.[0]?.text).toMatch(/only company admins/i);
    expect(after.result?.structuredContent).toBeUndefined();
  });

  it("a tool argument that names another company is ignored: the token's company is used", async () => {
    const alice = await createUser("Alice Argument");
    const bob = await createUser("Bob Argument");
    const token = await tokenFor(alice);

    for (const args of [{ org_id: bob.orgId }, { orgId: bob.orgId }, { companyId: bob.orgId, user_id: bob.userId }]) {
      const reply = await call(token, "list_company_members", args);
      // Either the call is refused outright, or it answers for Alice's company only.
      if (reply.error || reply.result?.isError) continue;
      const text = JSON.stringify(reply.result);
      expect(text).toContain("Alice Argument");
      expect(text).not.toContain("Bob Argument");
    }
  });

  it("no tool lists an org_id or user_id input to begin with", async () => {
    const token = await tokenFor(await createUser("Inputs"));
    const tools = (await rpc(token, "tools/list")).result?.tools ?? [];
    for (const tool of tools) {
      const names = Object.keys(tool.inputSchema?.properties ?? {});
      expect(names, tool.name).not.toContain("org_id");
      expect(names, tool.name).not.toContain("user_id");
    }
  });
});
