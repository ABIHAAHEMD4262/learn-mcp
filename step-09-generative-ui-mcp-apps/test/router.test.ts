import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bindingFor } from "../src/tenant/router";
import { type Reply, addMember, asTenant, call, createUser, ensureCompany, tokenFor } from "./helpers";

// Step 07, prompt 4: the tenant router. The same company, the same token and the same tool call
// reach the shared database while the company is on the shared tier, and its own database
// (stockroom_enterprise) once its row in D1's "tenants" table says enterprise. The tools never
// know which one they used.
//
// Runs against step-09-dev: neondb and stockroom_enterprise. The owner seeds a customer and a
// product in each database, with a different customer name in each, so a call that reaches the
// wrong database can't find its customer. Everything for this test's company is removed after.

const SUFFIX = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
const ORG = `zz_router_${SUFFIX}`;
const SHARED_SHOP = `Shared Shop ${SUFFIX}`;
const OWN_SHOP = `Own Database Shop ${SUFFIX}`;
const PRODUCT = `Router Tea ${SUFFIX}`;
const TABLES = ["order_items", "orders", "products", "customers", "categories"];

const shared = () => env.MIGRATION_DATABASE_URL;
const enterprise = () => env.ENTERPRISE_MIGRATION_DATABASE_URL;
let token: string;

async function seed(url: string, customer: string): Promise<void> {
  await asTenant(url, ORG, [[
    `WITH c AS (INSERT INTO categories (org_id, name) VALUES ($1, 'Pantry') RETURNING category_id),
          cu AS (INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, 'Lahore'))
     INSERT INTO products (org_id, name, category_id, list_price) SELECT $1, $4, c.category_id, 3.00 FROM c`,
    [ORG, customer, `${customer.replaceAll(" ", "-").toLowerCase()}@router.example`, PRODUCT],
  ]]);
}

async function orderCount(url: string): Promise<number> {
  const [[row]] = await asTenant(url, ORG, [["SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [ORG]]], { write: false });
  return Number((row as { n: number }).n);
}

async function setTier(tier: "shared" | "enterprise" | null, binding: string | null = null): Promise<void> {
  if (tier === null) {
    await env.AUTH_DB.prepare('DELETE FROM "tenants" WHERE "org_id" = ?').bind(ORG).run();
    return;
  }
  await env.AUTH_DB.prepare(
    'INSERT INTO "tenants" ("org_id", "tier", "database_binding") VALUES (?, ?, ?) ON CONFLICT ("org_id") DO UPDATE SET "tier" = excluded."tier", "database_binding" = excluded."database_binding"',
  )
    .bind(ORG, tier, binding)
    .run();
}

const order = (customer: string) =>
  call(token, "create_order", { customer, orderDate: "2026-12-11", items: [{ product: PRODUCT, quantity: 1 }] });

function ok(reply: Reply): void {
  expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
  expect(reply.result?.isError, JSON.stringify(reply.result?.content)).toBeFalsy();
}

beforeAll(async () => {
  if (!shared() || !enterprise()) {
    throw new Error("These tests need MIGRATION_DATABASE_URL (step-09-dev) in .dev.vars, and the stockroom_enterprise database on step-09-dev.");
  }
  await seed(shared(), SHARED_SHOP);
  await seed(enterprise(), OWN_SHOP);
  await ensureCompany(ORG, `Router test ${SUFFIX}`);
  const rita = await createUser("Rita Router");
  await addMember(rita.userId, ORG, "member");
  token = await tokenFor({ userId: rita.userId, orgId: ORG });
});

afterAll(async () => {
  for (const url of [shared(), enterprise()]) {
    if (url) await asTenant(url, ORG, TABLES.map((table) => [`DELETE FROM ${table} WHERE org_id = $1`, [ORG]]));
  }
  await setTier(null);
});

describe("bindingFor: which database serves a company", () => {
  it("a shared-tier company uses the shared database", async () => {
    expect(await bindingFor({ orgId: ORG, tier: "shared" })).toBe("HYPERDRIVE");
  });

  it("an enterprise company uses the binding its tenants row names", async () => {
    await setTier("enterprise", "HYPERDRIVE_ENTERPRISE");
    expect(await bindingFor({ orgId: ORG, tier: "enterprise" })).toBe("HYPERDRIVE_ENTERPRISE");
    await setTier(null);
  });

  it("refuses an enterprise company whose row names an unknown binding, or the shared one", async () => {
    await setTier("enterprise", "HYPERDRIVE_SOMEONE_ELSE");
    await expect(bindingFor({ orgId: ORG, tier: "enterprise" })).rejects.toThrow(/No dedicated database/);
    await setTier("enterprise", "HYPERDRIVE");
    await expect(bindingFor({ orgId: ORG, tier: "enterprise" })).rejects.toThrow(/No dedicated database/);
    await setTier(null);
  });
});

describe("the same tool call is routed by the company's tier", () => {
  it("on the shared tier, create_order writes to the shared database only", async () => {
    await setTier(null);
    ok(await order(SHARED_SHOP));
    expect(await orderCount(shared())).toBe(1);
    expect(await orderCount(enterprise())).toBe(0);
  });

  it("moved to the enterprise tier, the next call writes to its own database only", async () => {
    await setTier("enterprise", "HYPERDRIVE_ENTERPRISE");
    ok(await order(OWN_SHOP));
    expect(await orderCount(enterprise())).toBe(1);
    expect(await orderCount(shared())).toBe(1);

    // The shared database's customer is out of reach now: the call went to the other database.
    const reply = await order(SHARED_SHOP);
    expect(reply.result?.isError).toBe(true);
    expect(await orderCount(shared())).toBe(1);
  });

  it("list_orders shows only the database the company is routed to", async () => {
    await setTier("enterprise", "HYPERDRIVE_ENTERPRISE");
    const own = JSON.stringify((await call(token, "list_orders", {})).result);
    expect(own).toContain(OWN_SHOP);
    expect(own).not.toContain(SHARED_SHOP);

    await setTier(null);
    const back = JSON.stringify((await call(token, "list_orders", {})).result);
    expect(back).toContain(SHARED_SHOP);
    expect(back).not.toContain(OWN_SHOP);
  });

  it("a company with broken routing gets a clear error, and never another database", async () => {
    await setTier("enterprise", "HYPERDRIVE_SOMEONE_ELSE");
    const reply = await call(token, "list_orders", {});
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content?.[0]?.text).toMatch(/database isn't set up yet/);
    expect(JSON.stringify(reply.result)).not.toContain(SHARED_SHOP);
    await setTier(null);
  });
});
