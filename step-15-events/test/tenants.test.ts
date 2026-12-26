import { neon } from "@neondatabase/serverless";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Reply, addMember, asTenant, call, createUser, ensureCompany, rpc, tokenFor } from "./helpers";

// Cross-tenant suite: company A can't read or write company B's rows, through any tool or
// straight at the database as mcp_connector.
//
// Company A is the demo company (the sample data, db/migrations/0001 to 0004). Company B is a
// small fake company this file adds to step-15-dev as the owner, with a marker in every name, and
// removes again at the end. Then:
// 1. every tool is called as A, with every choice it offers, and B's marker must never appear;
// 2. every tool is called as B, and the demo company's data must never appear;
// 3. the data matrix (book lesson 19.12): as each role, mcp_connector AND the owner, with company
//    A set, every table is read, inserted into, updated and deleted from for company B, and every
//    attempt must be refused or touch nothing; and every tool must still show A its own data;
// 4. every table with an org_id column has row-level security on and forced, with tenant_rows.
//
// TOOL_CASES lists every tool and how to call it. If someone adds a tool and doesn't add it here,
// the first test fails, so a new tool can't skip this suite.

const SUFFIX = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
const ORG_B = `zz_tenant_b_${SUFFIX}`;
const MARK_B = `ZZB${SUFFIX}`; // in every name company B owns
const DEMO_ORG = "demo";
const DEMO_MARK = "Lakeside Grocers"; // a demo customer, in many answers
// A policy document each company gets for the data matrix (0010), removed again at the end.
const POLICY_DOC = `tenants-test-${SUFFIX}`;
// One policy document with one passage, for the company set in the transaction. The embedding is
// a constant vector: the matrix tests who can reach the row, not what it means.
const POLICY_ROWS = (mark: string): [string, unknown[]][] => [
  ["INSERT INTO policy_documents (org_id, document_id, title) VALUES (current_setting('app.tenant_id'), $1, $2)", [POLICY_DOC, `${mark} policy`]],
  [
    `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
     VALUES (current_setting('app.tenant_id'), $1, 1, $2, array_fill(0.01::real, ARRAY[1024])::vector, 'test-matrix')`,
    [POLICY_DOC, `${mark} rule one`],
  ],
];

// One import with one row for each company in the matrix (0014), removed again at the end.
const IMPORT_ID = crypto.randomUUID();
const IMPORT_ROWS: [string, unknown[]][] = [
  ["INSERT INTO imports (org_id, import_id, created_by, total_rows) VALUES (current_setting('app.tenant_id'), $1, 'matrix-test', 1)", [IMPORT_ID]],
  ["INSERT INTO import_rows (org_id, import_id, row_no, outcome) VALUES (current_setting('app.tenant_id'), $1, 2, 'saved')", [IMPORT_ID]],
];

// One report for each company in the matrix (0015), removed again at the end.
const REPORT_ID = crypto.randomUUID();
const REPORT_ROWS: [string, unknown[]][] = [
  ["INSERT INTO reports (org_id, report_id, created_by, report_year) VALUES (current_setting('app.tenant_id'), $1, 'matrix-test', 2026)", [REPORT_ID]],
];

// One event for each company in the matrix (0017), removed again at the end. It takes the next number.
const EVENT_ID = crypto.randomUUID();
const EVENT_ROWS = (mark: string): [string, unknown[]][] => [
  [
    `INSERT INTO event_outbox (org_id, event_no, event_id, name, data, created_by, request_id)
     SELECT current_setting('app.tenant_id'), COALESCE(max(event_no), 0) + 1, $1, 'order.created',
            jsonb_build_object('orderNumber', 'SO-1', 'customer', $2::text, 'total', 1, 'currency', 'USD'), 'matrix-test', 'test'
     FROM event_outbox WHERE org_id = current_setting('app.tenant_id')`,
    [EVENT_ID, mark],
  ],
];

const QUESTIONS = [
  "monthly_revenue", "top_products", "best_customers", "revenue_by_category", "revenue_by_city",
  "average_order_value", "largest_orders", "slow_movers", "inactive_customers", "price_changes",
];
const COMPARISONS = ["customer_cities", "revenue_by_category", "product_prices"];

// Every tool, with every set of arguments worth calling. Keep this in step with src/server.ts.
const TOOL_CASES: Record<string, Record<string, unknown>[]> = {
  describe_schema: [{}],
  list_recent_events: [{}, { event: "order.created", limit: 50 }, { after: "0", limit: 50 }],
  answer_business_question: QUESTIONS.map((question) => ({ question, limit: 20 })),
  compare_designs: COMPARISONS.map((comparison) => ({ comparison })),
  list_company_members: [{}],
  list_orders: [{}, { pageSize: 50 }, { customer: "a" }, { product: "a" }],
  get_sales_summary: ["month", "product", "customer"].map((groupBy) => ({ groupBy, top: 25 })),
  // create_order writes, so it has no "succeeds and shows nothing of B" case here. Its
  // cross-company cases are in "create_order across companies" below.
  create_order: [],
  // Step 11: the draft order. The cross-company cases for its writes are in test/draft-order.test.ts.
  view_draft: [{}],
  add_to_draft: [],
  clear_draft: [],
  submit_draft: [],
  // Step 07's company tools. The two that only read are called here; the three that write (admin
  // only) have their cross-company cases in test/company.test.ts.
  list_my_companies: [{}],
  get_company_settings: [{}],
  // Step 12: writes (admin only). Its cross-company cases are in test/bulk-import.test.ts.
  bulk_import_orders: [],
  // Read-only. Imports of other people and companies are in test/import-status.test.ts.
  get_import_status: [{}],
  // Step 13: writes. Its cross-company cases, and other companies' reports, are in test/report-tools.test.ts.
  start_sales_report: [],
  // Step 14: writes. Its cross-company cases are in test/report-tasks.test.ts.
  generate_sales_report: [],
  approve_report: [],
  get_report_status: [{}],
  update_company_settings: [],
  // Step 10: writes (admin only). Its cross-company cases are in test/tenancy/skills.test.ts.
  update_company_playbook: [],
  invite_member: [],
  remove_member: [],
  // Step 08's search tools: a question that matches a rule, one that matches nothing, and a product
  // request. Company B's own search fixtures are in test/search.test.ts.
  search_sales_policy: [{ question: "How much discount can a new customer get?" }, { question: "What is the weather on Mars today?" }],
  find_products: [{ need: "spray for wiping tables" }, { need: "something to clean kitchen counters", limit: 10 }],
  // Writes (admin only): its cross-company cases are in test/add-policy-document.test.ts.
  add_policy_document: [],
  // Step 09: the order form's lists (read-only), with and without names to fill in.
  open_order_form: [{}, { customer: "a", items: [{ product: "a", quantity: 1 }] }],
};

// The tables that hold company rows. Test 4 also finds any new one by its org_id column.
const COMPANY_TABLES = [
  "public.categories", "public.customers", "public.products", "public.orders", "public.order_items",
  "public.company_settings", "public.company_playbook", "public.policy_documents", "public.policy_passages",
  "public.imports", "public.import_rows", "public.reports", "public.event_outbox",
  "staging.flat_sales", "staging.sales_1nf", "staging.orders_2nf", "staging.order_lines_2nf",
];


let tokenA: string; // Ada, an admin of the demo company
let tokenB: string; // Ben, an admin of company B
let benEmail: string;

beforeAll(async () => {
  if (!env.CONNECTOR_DATABASE_URL || !env.MIGRATION_DATABASE_URL) {
    throw new Error("These tests need CONNECTOR_DATABASE_URL (mcp_connector) and MIGRATION_DATABASE_URL (owner) for step-15-dev in .dev.vars.");
  }

  // Company B's fake sales, one of each row, written by the owner acting as company B (the company
  // is set the way the seed script sets it). Values are parameters.
  await asTenant(env.MIGRATION_DATABASE_URL, ORG_B, [
    [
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
    ],
    [
      // line_id comes from its sequence (0008).
      `INSERT INTO staging.flat_sales
         (org_id, order_number, order_date, customer_name, customer_email, customer_city,
          product_name, category, unit_price, quantity)
       VALUES ($1, $2 || '-1', DATE '2026-03-15', $2 || ' customer',
               lower($2) || '@tenant-b.example', $2 || ' city', $2 || ' product', $2 || ' category', '7.77', '3')`,
      [ORG_B, MARK_B],
    ],
    // Company B's settings (0009), so the matrix has a B row to try to reach.
    ["INSERT INTO company_settings (org_id, currency) VALUES ($1, 'EUR')", [ORG_B]],
    // Company B's playbook (0012).
    ["INSERT INTO company_playbook (org_id, monthly_sales_target) VALUES ($1, 4321)", [ORG_B]],
    // Company B's policy document and passage (0010).
    ...POLICY_ROWS(MARK_B),
    // Company B's import (0014).
    ...IMPORT_ROWS,
    // Company B's report (0015).
    ...REPORT_ROWS,
    // Company B's event (0017).
    ...EVENT_ROWS(MARK_B),
  ]);
  // The demo company's own policy document for the matrix, removed again at the end.
  await asTenant(env.MIGRATION_DATABASE_URL, DEMO_ORG, [...POLICY_ROWS("Demo"), ...IMPORT_ROWS, ...REPORT_ROWS, ...EVENT_ROWS("Demo")]);
  // The demo company's settings row, so the matrix finds one of A's own rows in every table. It is
  // ordinary demo data and stays (the defaults, written once).
  await asTenant(env.MIGRATION_DATABASE_URL, DEMO_ORG, [["INSERT INTO company_settings (org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING", [DEMO_ORG]]]);

  // ... and a playbook row, only if it has none (step 10). Marked, so only this one is removed again.
  await asTenant(env.MIGRATION_DATABASE_URL, DEMO_ORG, [["INSERT INTO company_playbook (org_id, updated_by) VALUES ($1, 'matrix-test') ON CONFLICT (org_id) DO NOTHING", [DEMO_ORG]]]);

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
  // Children before parents, because of the foreign keys. As company B, like the seed.
  await asTenant(
    env.MIGRATION_DATABASE_URL,
    ORG_B,
    ["event_outbox", "reports", "policy_passages", "policy_documents", "company_playbook", "company_settings", "staging.flat_sales", "import_rows", "order_items", "orders", "imports", "products", "customers", "categories"].map((table) => [
      `DELETE FROM ${table} WHERE org_id = $1`,
      [ORG_B],
    ]),
  );
  // The demo company's test document (its passage goes with it: ON DELETE CASCADE).
  await asTenant(env.MIGRATION_DATABASE_URL, DEMO_ORG, [
    // By author, not by ID, so a row left by a run that broke off goes too.
    ["DELETE FROM event_outbox WHERE org_id = $1 AND created_by = 'matrix-test'", [DEMO_ORG]],
    ["DELETE FROM reports WHERE org_id = $1 AND report_id = $2", [DEMO_ORG, REPORT_ID]],
    ["DELETE FROM import_rows WHERE org_id = $1 AND import_id = $2", [DEMO_ORG, IMPORT_ID]],
    ["DELETE FROM imports WHERE org_id = $1 AND import_id = $2", [DEMO_ORG, IMPORT_ID]],
    ["DELETE FROM policy_documents WHERE org_id = $1 AND document_id = $2", [DEMO_ORG, POLICY_DOC]],
    ["DELETE FROM company_playbook WHERE org_id = $1 AND updated_by = 'matrix-test'", [DEMO_ORG]],
  ]);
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
  }, 180_000); // Every tool with every argument over fresh local Neon connections, like the test below.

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
  }, 180_000); // Every tool with every argument, each over a fresh local Neon connection: slow locally, fast through Hyperdrive.
});

describe("create_order across companies", () => {
  const orderCount = async (orgId: string) =>
    (await asTenant(env.MIGRATION_DATABASE_URL, orgId, [["SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId]]]))[0]![0];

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

// The data matrix (book lesson 19.12): the Worker's role, mcp_connector, against every company
// table, with every kind of statement, acting as company A and aiming at company B.
//
// Why not the owner too: on Neon, neondb_owner has BYPASSRLS (only a superuser could remove it),
// so no policy can bind it, FORCE or not. The matrix would just show it seeing everything. What
// keeps that safe is that the Worker never connects as the owner: it holds no owner connection
// string, and Hyperdrive logs in as mcp_connector. The last test below pins both facts down.
//
// Nothing here may ever change real data, even if a policy is broken. So every write runs as
//   WITH changed AS (<the write> RETURNING 1) SELECT <always an error>
// in one transaction, and the error code says what happened, then everything rolls back:
//   42501  refused: a missing privilege or row-level security's WITH CHECK said no   (good)
//   22012  allowed, but it touched no rows (row-level security hid B's rows)          (good)
//   22P02  allowed, and it changed rows                                               (a leak)
//   other  (for example 23503, a foreign key) the write got past row-level security   (a leak)
const NOTHING_CHANGED = "22012";
const REFUSED = "42501";

const ROLES = {
  mcp_connector: () => env.CONNECTOR_DATABASE_URL,
} as const;

async function attempt(url: string, write: string): Promise<string> {
  try {
    await asTenant(url, DEMO_ORG, [
      [
        `WITH changed AS (${write} RETURNING 1)
         SELECT CASE WHEN count(*) = 0 THEN 1 / (count(*) - count(*)) ELSE ('rows changed: ' || count(*))::int END FROM changed`,
        [ORG_B],
      ],
    ]);
    return "committed"; // impossible: the SELECT above always fails
  } catch (error) {
    return String((error as { code?: string }).code ?? (error as Error).message);
  }
}

// A copy of one of company A's own rows, relabelled as company B's. Identity columns are copied
// too (OVERRIDING SYSTEM VALUE), so the insert needs no knowledge of each table's columns.
const insertForB = (table: string) =>
  `INSERT INTO ${table} OVERRIDING SYSTEM VALUE
   SELECT (jsonb_populate_record(NULL::${table}, to_jsonb(r) || jsonb_build_object('org_id', $1::text))).*
   FROM (SELECT * FROM ${table} LIMIT 1) r`;

describe("the data matrix: as company A, against company B", () => {
  for (const [role, url] of Object.entries(ROLES)) {
    describe(role, () => {
      it.each(COMPANY_TABLES)(`%s: sees A's own rows, and none of B's even asked for by org_id`, async (table) => {
        const [[row]] = await asTenant(
          url(),
          DEMO_ORG,
          [[`SELECT count(*) FILTER (WHERE org_id = 'demo')::int AS own, count(*) FILTER (WHERE org_id <> 'demo')::int AS others FROM ${table}`]],
          { write: false },
        );
        expect(row!.others, `${role} sees another company's rows in ${table}`).toBe(0);
        expect(row!.own as number, `${role} can't see company A's own rows in ${table}`).toBeGreaterThan(0);
      });

      it.each(COMPANY_TABLES)("%s: can't insert a row for B", async (table) => {
        expect(await attempt(url(), insertForB(table))).toBe(REFUSED);
      });

      it.each(COMPANY_TABLES)("%s: can't update B's rows, or move A's own rows to B", async (table) => {
        for (const write of [
          `UPDATE ${table} SET org_id = org_id WHERE org_id = $1`,
          `UPDATE ${table} SET org_id = $1 WHERE ctid = (SELECT ctid FROM ${table} LIMIT 1)`,
        ]) {
          const result = await attempt(url(), write);
          expect([REFUSED, NOTHING_CHANGED], `${role}: ${write}`).toContain(result);
          // Moving A's own row to B must be refused outright: it is visible, so only WITH CHECK
          // (or a missing UPDATE privilege) can stop it.
          if (write.includes("ctid")) expect(result, `${role}: ${write}`).toBe(REFUSED);
        }
      });

      it.each(COMPANY_TABLES)("%s: can't delete B's rows", async (table) => {
        expect([REFUSED, NOTHING_CHANGED]).toContain(await attempt(url(), `DELETE FROM ${table} WHERE org_id = $1`));
      });

      it("with no company set, every table shows no rows at all", async () => {
        for (const table of COMPANY_TABLES) {
          expect(await neon(url()).query(`SELECT count(*)::int AS n FROM ${table}`), `${role} ${table}`).toEqual([{ n: 0 }]);
        }
      });
    });
  }

  it("company B's rows are all still there afterwards", async () => {
    const [[b]] = await asTenant(env.MIGRATION_DATABASE_URL, ORG_B, [
      ["SELECT (SELECT count(*) FROM orders WHERE org_id = $1)::int AS orders, (SELECT count(*) FROM order_items WHERE org_id = $1)::int AS lines", [ORG_B]],
    ]);
    expect(b).toEqual({ orders: 1, lines: 1 });
  });

  // The tools' side of the matrix: as company A, every tool that reads sales shows A's OWN data.
  // An empty answer would mean a query ran without the company set (outside forTenant), where
  // row-level security quietly hides every row.
  it.each([
    ["answer_business_question", { question: "monthly_revenue" }, (s: Record<string, unknown>) => (s.rows as unknown[]).length],
    ["answer_business_question", { question: "top_products" }, (s: Record<string, unknown>) => (s.rows as unknown[]).length],
    ["compare_designs", { comparison: "customer_cities" }, (s: Record<string, unknown>) => Math.min((s.flat as unknown[]).length, (s.normalized as unknown[]).length)],
    ["list_orders", {}, (s: Record<string, unknown>) => (s.orders as unknown[]).length],
    ["get_sales_summary", { groupBy: "month" }, (s: Record<string, unknown>) => (s.groups as unknown[]).length],
  ] as const)("%s %j shows company A its own data", async (tool, args, size) => {
    const reply = await call(tokenA, tool, args);
    ok(reply, tool);
    expect(size(reply.result?.structuredContent ?? {}), `${tool} returned nothing for company A`).toBeGreaterThan(0);
  });
});

describe("the database's own settings", () => {
  it("the Worker's role is mcp_connector, which can't bypass the policies; the owner can, so the Worker never uses it", async () => {
    // The local stand-in for Hyperdrive's login (cloudflare.config.ts reads the same variable).
    expect(new URL(env.CONNECTOR_DATABASE_URL).username).toBe("mcp_connector");
    const roles = await neon(env.CONNECTOR_DATABASE_URL).query(
      "SELECT rolname, rolbypassrls FROM pg_roles WHERE rolname IN ('mcp_connector', 'neondb_owner') ORDER BY rolname",
    );
    expect(roles).toEqual([
      { rolname: "mcp_connector", rolbypassrls: false },
      { rolname: "neondb_owner", rolbypassrls: true },
    ]);
  });

  it("every table with an org_id column has row-level security on, forced, with the tenant_rows policy only", async () => {
    const tables = await neon(env.CONNECTOR_DATABASE_URL).query(`
      SELECT n.nspname || '.' || c.relname AS name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
             (SELECT array_agg(p.polname::text ORDER BY p.polname) FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
      WHERE c.relkind = 'r' AND n.nspname IN ('public', 'staging')
      ORDER BY 1`);
    expect(tables.map((t) => t.name).sort()).toEqual([...COMPANY_TABLES].sort());
    for (const t of tables) {
      expect({ enabled: t.enabled, forced: t.forced, policies: t.policies }, String(t.name)).toEqual({
        enabled: true,
        forced: true,
        policies: ["tenant_rows"],
      });
    }
  });

  it("each policy compares org_id with app.tenant_id, for both reading and writing", async () => {
    const policies = await neon(env.CONNECTOR_DATABASE_URL).query(`
      SELECT polrelid::regclass::text AS table_name, pg_get_expr(polqual, polrelid) AS using_expr,
             pg_get_expr(polwithcheck, polrelid) AS check_expr, polroles::regrole[]::text[] AS roles
      FROM pg_policy WHERE polname = 'tenant_rows'`);
    expect(policies.length).toBe(COMPANY_TABLES.length);
    const rule = "(org_id = current_setting('app.tenant_id'::text, true))";
    for (const p of policies) {
      expect({ using: p.using_expr, check: p.check_expr, roles: p.roles }, String(p.table_name)).toEqual({
        using: rule,
        check: rule,
        roles: ["-"], // "-" is PUBLIC: every role, the owner included
      });
    }
  });
});
