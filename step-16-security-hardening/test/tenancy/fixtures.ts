import { env } from "cloudflare:workers";
import type { TenantContext } from "../../src/tenant";
import { addMember, asTenant, createUser, ensureCompany, mintToken } from "../helpers";

// Two companies for the cross-tenant suite, one on each tier (TENANCY.md):
//   A: shared tier, rows in the shared database (neondb on step-16-dev)
//   B: dedicated tier, rows in its own database (stockroom_enterprise on step-16-dev), routed there
//      by its row in D1's "tenants" table
// Each has an admin, and one person (Cara) is a member of both. Every name a company owns carries
// its marker, so any answer that leaks the other company's data is easy to spot.

const SUFFIX = crypto.randomUUID().replaceAll("-", "").slice(0, 10);

export type Company = {
  orgId: string;
  mark: string; // in every name this company owns
  ownerUrl: () => string; // the owner's string for this company's database (test set-up only)
  tier: "shared" | "enterprise";
};

export const A: Company = { orgId: `zz_ten_a_${SUFFIX}`, mark: `ZZA${SUFFIX}`, ownerUrl: () => env.MIGRATION_DATABASE_URL, tier: "shared" };
export const B: Company = { orgId: `zz_ten_b_${SUFFIX}`, mark: `ZZB${SUFFIX}`, ownerUrl: () => env.ENTERPRISE_MIGRATION_DATABASE_URL, tier: "enterprise" };

// The import each company starts with. The same ID in both on purpose: it is the company that must
// keep them apart.
export const IMPORT_ID = crypto.randomUUID();
// The same for a sales report (step 13).
export const REPORT_ID = crypto.randomUUID();

export type People = {
  ada: { userId: string; token: string; email: string }; // admin of A
  ben: { userId: string; token: string; email: string }; // admin of B
  cara: { userId: string; tokenA: string; tokenB: string; email: string }; // member of both
};

export const customer = (c: Company) => `${c.mark} customer`;
export const product = (c: Company) => `${c.mark} product`;

export function contextFor(c: Company, userId: string, role: "admin" | "member" = "admin"): TenantContext {
  return { orgId: c.orgId, userId, role, tier: c.tier, requestId: `test-${SUFFIX}` };
}

// One of each business row, plus a settings row, written by the owner acting as the company.
async function seedRows(c: Company): Promise<void> {
  await asTenant(c.ownerUrl(), c.orgId, [
    [
      `WITH cat AS (INSERT INTO categories (org_id, name) VALUES ($1, $2 || ' category') RETURNING category_id),
            cu AS (INSERT INTO customers (org_id, name, email, city)
                   VALUES ($1, $2 || ' customer', lower($2) || '@tenancy.example', $2 || ' city') RETURNING customer_id),
            p AS (INSERT INTO products (org_id, name, category_id, list_price)
                  SELECT $1, $2 || ' product', category_id, 9.99 FROM cat RETURNING product_id),
            o AS (INSERT INTO orders (org_id, order_number, customer_id, order_date)
                  SELECT $1, $2 || '-1', customer_id, DATE '2026-03-15' FROM cu RETURNING order_id)
       INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       SELECT $1, o.order_id, 1, p.product_id, 3, 7.77 FROM o, p`,
      [c.orgId, c.mark],
    ],
    [
      `INSERT INTO staging.flat_sales
         (org_id, order_number, order_date, customer_name, customer_email, customer_city,
          product_name, category, unit_price, quantity)
       VALUES ($1, $2 || '-1', DATE '2026-03-15', $2 || ' customer', lower($2) || '@tenancy.example',
               $2 || ' city', $2 || ' product', $2 || ' category', '7.77', '3')`,
      [c.orgId, c.mark],
    ],
    ["INSERT INTO company_settings (org_id, currency, sales_threshold) VALUES ($1, $2, $3)", [c.orgId, c.tier === "shared" ? "GBP" : "JPY", c.tier === "shared" ? 111 : 222]],
    // Step 10: a playbook each, with the marker in its text.
    [
      `INSERT INTO company_playbook (org_id, monthly_sales_target, product_terms, sign_off_steps)
       VALUES ($1, 5000, jsonb_build_array(jsonb_build_object('term', 'case', 'meaning', $2 || ' case')), jsonb_build_array($2 || ' sign-off'))`,
      [c.orgId, c.mark],
    ],
    // Step 12: a finished import each, with the marker in its failed row's reason.
    ["INSERT INTO imports (org_id, import_id, created_by, total_rows, status, ended_at) VALUES ($1, $2, 'someone', 1, 'finished', now())", [c.orgId, IMPORT_ID]],
    ["INSERT INTO import_rows (org_id, import_id, row_no, outcome, reason) VALUES ($1, $2, 2, 'failed', $3 || ' reason')", [c.orgId, IMPORT_ID, c.mark]],
    // Step 13: a published report each, with the marker inside it.
    [
      `INSERT INTO reports (org_id, report_id, created_by, report_year, status, report, saved_at, ended_at, approved_by)
       VALUES ($1, $2, 'someone', 2026, 'published', jsonb_build_object('mark', $3::text), now(), now(), 'someone')`,
      [c.orgId, REPORT_ID, c.mark],
    ],
    // Step 15: an event each, with the marker as its customer.
    [
      `INSERT INTO event_outbox (org_id, event_no, event_id, name, data, created_by, request_id)
       VALUES ($1, 1, gen_random_uuid(), 'order.created',
               jsonb_build_object('orderNumber', 'SO-1', 'customer', $2::text, 'total', 1, 'currency', 'USD'), 'someone', 'seed')`,
      [c.orgId, c.mark],
    ],
  ]);
}

export async function setUp(): Promise<People> {
  if (!env.CONNECTOR_DATABASE_URL || !env.MIGRATION_DATABASE_URL || !env.ENTERPRISE_MIGRATION_DATABASE_URL) {
    throw new Error("The tenancy suite needs step-16-dev in .dev.vars and the stockroom_enterprise database on it (npm run db:migrate).");
  }
  await seedRows(A);
  await seedRows(B);

  await ensureCompany(A.orgId, `${A.mark} Company`);
  await ensureCompany(B.orgId, `${B.mark} Company`);
  // B is the enterprise customer: its own database, through its own Hyperdrive binding.
  await env.AUTH_DB.prepare(`INSERT INTO "tenants" ("org_id", "tier", "database_binding") VALUES (?, 'enterprise', 'HYPERDRIVE_ENTERPRISE')`)
    .bind(B.orgId)
    .run();

  const make = async (name: string) => {
    const user = await createUser(name);
    const email = (await env.AUTH_DB.prepare('SELECT "email" FROM "user" WHERE "id" = ?').bind(user.userId).first<string>("email")) ?? "";
    return { userId: user.userId, email };
  };
  const ada = await make(`Ada ${A.mark}`);
  const ben = await make(`Ben ${B.mark}`);
  const cara = await make("Cara Both");
  await addMember(ada.userId, A.orgId, "admin");
  await addMember(ben.userId, B.orgId, "admin");
  await addMember(cara.userId, A.orgId, "member");
  await addMember(cara.userId, B.orgId, "member");

  const token = (userId: string, orgId: string) => mintToken({ sub: userId, org_id: orgId });
  return {
    ada: { ...ada, token: await token(ada.userId, A.orgId) },
    ben: { ...ben, token: await token(ben.userId, B.orgId) },
    cara: { ...cara, tokenA: await token(cara.userId, A.orgId), tokenB: await token(cara.userId, B.orgId) },
  };
}

export async function tearDown(): Promise<void> {
  for (const c of [A, B]) {
    const url = c.ownerUrl();
    if (!url) continue;
    // Children before parents, because of the foreign keys.
    await asTenant(
      url,
      c.orgId,
      ["event_outbox", "reports", "company_playbook", "company_settings", "staging.flat_sales", "import_rows", "order_items", "orders", "imports", "products", "customers", "categories"].map((table) => [
        `DELETE FROM ${table} WHERE org_id = $1`,
        [c.orgId],
      ]),
    );
  }
}
