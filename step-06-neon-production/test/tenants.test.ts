import { neon } from "@neondatabase/serverless";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Reply, addMember, call, createUser, ensureCompany, rpc, tokenFor } from "./helpers";

// Cross-tenant suite: company A can't read or write company B's rows, through any tool or
// straight at the database as mcp_connector.
//
// Company A is the demo company (the sample data, db/migrations/0001 to 0004). Company B is a
// small fake company this file adds to step-06-dev as the owner, with a marker in every name, and
// removes again at the end. Then:
// 1. every tool is called as A, with every choice it offers, and B's marker must never appear;
// 2. every tool is called as B, and the demo company's data must never appear;
// 3. as mcp_connector with company A set, B's rows are invisible in every table and can't be changed;
// 4. every table with an org_id column has row-level security on and forced.
//
// TOOL_CASES lists every tool and how to call it. If someone adds a tool and doesn't add it here,
// the first test fails, so a new tool can't skip this suite.

const SUFFIX = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
const ORG_B = `zz_tenant_b_${SUFFIX}`;
const MARK_B = `ZZB${SUFFIX}`; // in every name company B owns
const DEMO_ORG = "demo";
const DEMO_MARK = "Lakeside Grocers"; // a demo customer, in many answers

const QUESTIONS = [
  "monthly_revenue", "top_products", "best_customers", "revenue_by_category", "revenue_by_city",
  "average_order_value", "largest_orders", "slow_movers", "inactive_customers", "price_changes",
];
const COMPARISONS = ["customer_cities", "revenue_by_category", "product_prices"];

// Every tool, with every set of arguments worth calling. Keep this in step with src/server.ts.
const TOOL_CASES: Record<string, Record<string, unknown>[]> = {
  describe_schema: [{}],
  answer_business_question: QUESTIONS.map((question) => ({ question, limit: 20 })),
  compare_designs: COMPARISONS.map((comparison) => ({ comparison })),
  list_company_members: [{}],
  list_orders: [{}, { pageSize: 50 }, { customer: "a" }, { product: "a" }],
  get_sales_summary: ["month", "product", "customer"].map((groupBy) => ({ groupBy, top: 25 })),
  // create_order writes, so it has no "succeeds and shows nothing of B" case here. Its
  // cross-company cases are in "create_order across companies" below.
  create_order: [],
};

// The tables that hold company rows. Test 4 also finds any new one by its org_id column.
const COMPANY_TABLES = [
  "public.categories", "public.customers", "public.products", "public.orders", "public.order_items",
  "staging.flat_sales", "staging.sales_1nf", "staging.orders_2nf", "staging.order_lines_2nf",
];

const owner = () => neon(env.MIGRATION_DATABASE_URL);
const connector = () => neon(env.CONNECTOR_DATABASE_URL);

let tokenA: string; // Ada, an admin of the demo company
let tokenB: string; // Ben, an admin of company B
let benEmail: string;

beforeAll(async () => {
  if (!env.CONNECTOR_DATABASE_URL || !env.MIGRATION_DATABASE_URL) {
    throw new Error("These tests need CONNECTOR_DATABASE_URL (mcp_connector) and MIGRATION_DATABASE_URL (owner) for step-06-dev in .dev.vars.");
  }

  // Company B's fake sales, one of each row, as the owner. Values are parameters.
  const sql = owner();
  await sql.transaction([
    sql.query(
      `WITH c AS (INSERT INTO categories (org_id, name) VALUES ($1, $2 || ' category') RETURNING category_id),
            cu AS (INSERT INTO customers (org_id, name, email, city)
                   VALUES ($1, $2 || ' customer', lower($2) || '@tenant-b.example', $2 || ' city') RETURNING customer_id),
            p AS (INSERT INTO products (org_id, name, category_id, list_price)
                  SELECT $1, $2 || ' product', category_id, 9.99 FROM c RETURNING product_id),
            o AS (INSERT INTO orders (org_id, order_number, customer_id, order_date)
                  SELECT $1, $2 || '-1', customer_id, DATE '2026-03-15' FROM cu RETURNING order_id)
       INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       SELECT $1, o.order_id, 1, p.product_id, 3, 7.77 FROM o, p`,
      [ORG_B, MARK_B],
    ),
    sql.query(
      `INSERT INTO staging.flat_sales
         (line_id, org_id, order_number, order_date, customer_name, customer_email, customer_city,
          product_name, category, unit_price, quantity)
       SELECT COALESCE(max(line_id), 0) + 1, $1, $2 || '-1', DATE '2026-03-15', $2 || ' customer',
              lower($2) || '@tenant-b.example', $2 || ' city', $2 || ' product', $2 || ' category', '7.77', '3'
       FROM staging.flat_sales`,
      [ORG_B, MARK_B],
    ),
  ]);

  // The two companies and their admins, in the test's own D1.
  await ensureCompany(DEMO_ORG, "Demo Company");
  await ensureCompany(ORG_B, `${MARK_B} Company`);
  const ada = await createUser("Ada Demo Admin");
  const ben = await createUser(`Ben ${MARK_B}`);
  await addMember(ada.userId, DEMO_ORG, "admin");
  await addMember(ben.userId, ORG_B, "admin");
  benEmail = (await env.AUTH_DB.prepare('SELECT "email" FROM "user" WHERE "id" = ?').bind(ben.userId).first<string>("email")) ?? "";
  [tokenA, tokenB] = await Promise.all([
    tokenFor({ userId: ada.userId, orgId: DEMO_ORG }),
    tokenFor({ userId: ben.userId, orgId: ORG_B }),
  ]);
});

afterAll(async () => {
  if (!env.MIGRATION_DATABASE_URL) return;
  // Children before parents, because of the foreign keys.
  const sql = owner();
  await sql.transaction(
    ["staging.flat_sales", "order_items", "orders", "products", "customers", "categories"].map((table) =>
      sql.query(`DELETE FROM ${table} WHERE org_id = $1`, [ORG_B]),
    ),
  );
});

function ok(reply: Reply, label: string): string {
  expect(reply.error, `${label}: ${JSON.stringify(reply.error)}`).toBeUndefined();
  expect(reply.result?.isError, `${label}: ${JSON.stringify(reply.result?.content)}`).toBeFalsy();
  return JSON.stringify(reply);
}

describe("every tool is covered", () => {
  it("TOOL_CASES lists exactly the tools the server offers", async () => {
    const tools = (await rpc(tokenA, "tools/list")).result?.tools ?? [];
    expect(tools.map((t) => t.name).sort(), "A tool is missing from TOOL_CASES in test/tenants.test.ts").toEqual(
      Object.keys(TOOL_CASES).sort(),
    );
  });
});

describe("through the tools", () => {
  it("company A never sees company B's rows, with any tool or argument", async () => {
    for (const [tool, cases] of Object.entries(TOOL_CASES)) {
      for (const args of cases) {
        const label = `${tool} ${JSON.stringify(args)} as A`;
        const text = ok(await call(tokenA, tool, args), label);
        expect(text, label).not.toContain(MARK_B);
        expect(text, label).not.toContain(MARK_B.toLowerCase());
        expect(text, label).not.toContain(benEmail);
      }
    }
  });

  it("company B sees its own row and never company A's", async () => {
    for (const [tool, cases] of Object.entries(TOOL_CASES)) {
      for (const args of cases) {
        const label = `${tool} ${JSON.stringify(args)} as B`;
        const text = ok(await call(tokenB, tool, args), label);
        expect(text, label).not.toContain(DEMO_MARK);
      }
    }
    // And B's own data is really there, so the check above isn't passing on empty answers.
    const reply = await call(tokenB, "answer_business_question", { question: "average_order_value" });
    expect(reply.result?.structuredContent?.rows).toEqual([{ orders: 1, revenue: 23.31, average_order_value: 23.31 }]);
  });
});

describe("create_order across companies", () => {
  const orderCount = async (orgId: string) =>
    (await owner().query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId]))[0];

  it("A can't order for B's customer or B's product, and the error is the same as for a made-up name", async () => {
    const demoBefore = await orderCount(DEMO_ORG);
    const bBefore = await orderCount(ORG_B);
    const cases = [
      { real: { customer: `${MARK_B} customer`, items: [{ product: "x", quantity: 1 }] }, made: { customer: `${MARK_B} nobody`, items: [{ product: "x", quantity: 1 }] } },
      { real: { customer: DEMO_MARK, items: [{ product: `${MARK_B} product`, quantity: 1 }] }, made: { customer: DEMO_MARK, items: [{ product: `${MARK_B} nothing`, quantity: 1 }] } },
    ];
    for (const { real, made } of cases) {
      const realReply = await call(tokenA, "create_order", real);
      const madeReply = await call(tokenA, "create_order", made);
      expect(realReply.result?.isError).toBe(true);
      expect(madeReply.result?.isError).toBe(true);
      // Same wording apart from the name typed: nothing says B's name exists.
      const text = (reply: Reply, name: string) => JSON.stringify(reply.result?.content).replaceAll(name, "<name>");
      expect(text(realReply, real.customer === DEMO_MARK ? real.items[0]!.product : real.customer)).toBe(
        text(madeReply, made.customer === DEMO_MARK ? made.items[0]!.product : made.customer),
      );
      expect(JSON.stringify(realReply)).not.toContain(benEmail);
    }
    expect(await orderCount(DEMO_ORG)).toEqual(demoBefore);
    expect(await orderCount(ORG_B)).toEqual(bBefore);
  });
});

describe("straight at the database, as mcp_connector", () => {
  // Runs statements with company A set, the way forCompany() does, and returns the last result.
  async function asCompanyA(statement: string, writable = false): Promise<Record<string, unknown>[]> {
    const sql = connector();
    const results = await sql.transaction([
      ...(writable ? [sql.query("SET TRANSACTION READ WRITE")] : []),
      sql.query("SELECT set_config('app.org_id', $1, true)", [DEMO_ORG]),
      sql.query(statement, [ORG_B]),
    ]);
    return results.at(-1) as Record<string, unknown>[];
  }

  it.each(COMPANY_TABLES)("%s: with company A set, B's rows are invisible, even asked for by org_id", async (table) => {
    const [row] = await asCompanyA(
      `SELECT count(*) FILTER (WHERE org_id = $1)::int AS b_rows, count(*) FILTER (WHERE org_id <> 'demo')::int AS other_rows FROM ${table}`,
    );
    expect(row).toEqual({ b_rows: 0, other_rows: 0 });
  });

  it("with no company set, every table shows no rows at all", async () => {
    for (const table of COMPANY_TABLES) {
      expect(await connector().query(`SELECT count(*)::int AS n FROM ${table}`), table).toEqual([{ n: 0 }]);
    }
  });

  it.each([
    ["INSERT", "INSERT INTO categories (org_id, name) VALUES ($1, 'written by A')"],
    // mcp_connector MAY insert orders, so here it is row-level security's WITH CHECK, not a
    // missing privilege, that refuses an order written for company B while A is set.
    ["INSERT an order for", "INSERT INTO orders (org_id, order_number, customer_id, order_date) VALUES ($1, 'written by A', 1, current_date)"],
    ["UPDATE", "UPDATE categories SET name = 'changed by A' WHERE org_id = $1"],
    ["DELETE", "DELETE FROM order_items WHERE org_id = $1"],
  ])("can't %s company B's rows, even in a writable transaction", async (_, statement) => {
    await expect(asCompanyA(statement, true)).rejects.toMatchObject({ code: "42501" });
    const [b] = await owner().query("SELECT count(*)::int AS n FROM order_items WHERE org_id = $1", [ORG_B]);
    expect(b).toEqual({ n: 1 });
  });

  it("every table with an org_id column has row-level security on and forced", async () => {
    const tables = await connector().query(`
      SELECT n.nspname || '.' || c.relname AS name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
      WHERE c.relkind = 'r' AND n.nspname IN ('public', 'staging')
      ORDER BY 1`);
    expect(tables.map((t) => t.name).sort()).toEqual([...COMPANY_TABLES].sort());
    for (const t of tables) expect({ enabled: t.enabled, forced: t.forced }, String(t.name)).toEqual({ enabled: true, forced: true });
  });
});
