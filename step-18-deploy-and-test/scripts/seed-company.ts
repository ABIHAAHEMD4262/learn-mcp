import { Client } from "@neondatabase/serverless";
import { chooseTarget } from "./target.ts";
import { TENANT_DATABASES, withDatabase } from "../tenant-databases.ts";

// Copies the demo company's sample sales into one real company, so your signed-in account sees
// them through the tools. Run it with your company's ID (see NOTES.md or the step 05 thread for how
// to find it):
//
//   npm run db:seed -- <your-company-id>                      step-18-dev
//   npm run db:seed -- <your-company-id> --target=staging     step-18-staging (or --target=production)
//   ... --database=stockroom_enterprise                       a dedicated (enterprise) company's database
//
// It connects as the owner role (MIGRATION_DATABASE_URL or STAGING_ or PRODUCTION_MIGRATION_DATABASE_URL),
// because the Worker's mcp_connector may only add orders. It sets the company for each half of
// the copy, as described below.
//
// Safe to run twice: rows are matched by their natural keys (category and product name, customer
// email, order number), the spreadsheet is copied only once, and anything already there is
// skipped. It never changes or deletes rows.

// The company that owns the sample data loaded by db/migrations/0001 to 0004.
const DEMO_ORG = "demo";

const args = process.argv.slice(2);
const orgId = args.find((a) => !a.startsWith("--"))?.trim();
if (!orgId || orgId === DEMO_ORG) {
  console.error("Usage: npm run db:seed -- <your-company-id>   (the ID of your company in Better Auth, not 'demo')");
  process.exit(1);
}
let target;
try {
  target = chooseTarget(args.filter((a) => a.startsWith("--target")));
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
// Which tenant database to seed: the shared one by default, or a dedicated one by name for an
// enterprise company (step 07). Only names in tenant-databases.ts are accepted.
const dbFlag = args.find((a) => a.startsWith("--database="))?.slice("--database=".length) ?? "neondb";
if (!TENANT_DATABASES.some((d) => d.database === dbFlag)) {
  console.error(`Unknown database ${dbFlag}. Use one of: ${TENANT_DATABASES.map((d) => d.database).join(", ")}.`);
  process.exit(1);
}
const url = withDatabase(target.url, dbFlag);
console.log(`Branch: ${target.branch}. Database: ${dbFlag}.`);

// The copy happens in two halves of ONE transaction, each with the company set the way the
// Worker sets it (db/migrations/0008):
//   1. as "demo": copy the demo rows into temporary tables (private to this connection, dropped
//      at COMMIT);
//   2. as your company: insert from those temporary tables, looking up the new IDs by natural key.
//
// On Neon, neondb_owner has BYPASSRLS, which only a superuser could remove, so the policies don't
// actually bind this script. Every statement therefore also names its company itself: the
// snapshot says WHERE org_id = 'demo' (CREATE TABLE AS can't take a $1 parameter, and DEMO_ORG is
// a fixed constant, never input), and every insert writes org_id = $1. Setting the company anyway
// means the script works unchanged for a role without BYPASSRLS.
const SNAPSHOT = ["staging.flat_sales", "categories", "customers", "products", "orders", "order_items"].map(
  (table) => `CREATE TEMP TABLE demo_${table.replace("staging.", "")} ON COMMIT DROP AS SELECT * FROM ${table} WHERE org_id = '${DEMO_ORG}'`,
);

// One statement per table, parents before children, each copying the demo rows into the target
// company ($1) from the snapshot, and looking up the new IDs by natural key.
const STEPS: [table: string, sql: string][] = [
  // The flat spreadsheet too, so compare_designs has your company's own "before" to compare.
  // line_id comes from its sequence (0008). Skipped if the company already has a sheet.
  ["staging.flat_sales", `
    INSERT INTO staging.flat_sales
      (org_id, order_number, order_date, customer_name, customer_email, customer_city,
       product_name, category, unit_price, quantity)
    SELECT $1, order_number, order_date, customer_name, customer_email, customer_city,
           product_name, category, unit_price, quantity
    FROM demo_flat_sales
    WHERE NOT EXISTS (SELECT 1 FROM staging.flat_sales WHERE org_id = $1)
    ORDER BY line_id`],
  ["categories", `
    INSERT INTO categories (org_id, name)
    SELECT $1, name FROM demo_categories
    ON CONFLICT (org_id, name) DO NOTHING`],
  ["customers", `
    INSERT INTO customers (org_id, name, email, city)
    SELECT $1, name, email, city FROM demo_customers
    ON CONFLICT (org_id, email) DO NOTHING`],
  // The description (0010) comes too; its embedding is made later by `npm run embed`.
  ["products", `
    INSERT INTO products (org_id, name, category_id, list_price, description)
    SELECT $1, p.name, tc.category_id, p.list_price, p.description
    FROM demo_products p
    JOIN demo_categories dc ON dc.category_id = p.category_id
    JOIN categories tc ON tc.org_id = $1 AND tc.name = dc.name
    ON CONFLICT (org_id, name) DO NOTHING`],
  ["orders", `
    INSERT INTO orders (org_id, order_number, customer_id, order_date)
    SELECT $1, o.order_number, tc.customer_id, o.order_date
    FROM demo_orders o
    JOIN demo_customers dc ON dc.customer_id = o.customer_id
    JOIN customers tc ON tc.org_id = $1 AND tc.email = dc.email
    ORDER BY o.order_date, o.order_number
    ON CONFLICT (org_id, order_number) DO NOTHING`],
  ["order_items", `
    INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
    SELECT $1, tor.order_id, i.line_no, tp.product_id, i.quantity, i.unit_price
    FROM demo_order_items i
    JOIN demo_orders   dor ON dor.order_id = i.order_id
    JOIN orders        tor ON tor.org_id = $1 AND tor.order_number = dor.order_number
    JOIN demo_products dp  ON dp.product_id = i.product_id
    JOIN products      tp  ON tp.org_id = $1 AND tp.name = dp.name
    ON CONFLICT (org_id, order_id, line_no) DO NOTHING`],
];

const client = new Client(url);
try {
  await client.connect();
} catch (error) {
  console.error(`Could not connect to Neon (${error instanceof Error ? error.message : "network error"}). Check the connection string for ${target.branch} in .dev.vars.`);
  process.exit(1);
}

try {
  // All or nothing: a company never ends up with orders but no order lines.
  await client.query("BEGIN");
  // 1. As the demo company: take a private copy of its rows.
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [DEMO_ORG]);
  for (const sql of SNAPSHOT) await client.query(sql);
  // 2. As your company: write the copies. From here on, row-level security refuses any row
  //    that isn't your company's.
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  for (const [table, sql] of STEPS) {
    const result = await client.query(sql, [orgId]);
    console.log(`${table}: ${result.rowCount ?? 0} row(s) copied`);
  }
  await client.query("COMMIT");
  console.log(`Done: company ${orgId} has the sample sales.`);
} catch (error) {
  await client.query("ROLLBACK");
  console.error(`Nothing was copied: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await client.end();
}
