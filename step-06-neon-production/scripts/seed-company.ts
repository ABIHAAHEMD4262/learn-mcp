import { Client } from "@neondatabase/serverless";
import { chooseTarget } from "./target.ts";

// Copies the demo company's sample sales into one real company, so your signed-in account sees
// them through the tools. Run it with your company's ID (see NOTES.md or the step 05 thread for how
// to find it):
//
//   npm run db:seed -- <your-company-id>                      step-06-dev
//   npm run db:seed -- <your-company-id> --target=step-06     step-06, the deployed branch
//
// It connects as the owner role (MIGRATION_DATABASE_URL or STEP06_MIGRATION_DATABASE_URL),
// because the Worker's mcp_reader can't write. Row-level security (0006) lets the owner read
// and write every company's rows; that is what lets it copy demo rows into your company.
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
  target = chooseTarget(args.filter((a) => a.startsWith("--")));
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
const url = target.url;
console.log(`Branch: ${target.branch}.`);

// One statement per table, parents before children, each copying the demo rows into the target
// company ($2) and looking up the new IDs by natural key.
const STEPS: [table: string, sql: string][] = [
  // The flat spreadsheet too, so compare_designs has your company's own "before" to compare.
  // Its line_id is the sheet's row number and unique across the table, so the copies are
  // numbered after the highest existing row. Skipped if the company already has a sheet.
  ["staging.flat_sales", `
    INSERT INTO staging.flat_sales
      (line_id, org_id, order_number, order_date, customer_name, customer_email, customer_city,
       product_name, category, unit_price, quantity)
    SELECT (SELECT COALESCE(max(line_id), 0) FROM staging.flat_sales) + row_number() OVER (ORDER BY line_id),
           $2, order_number, order_date, customer_name, customer_email, customer_city,
           product_name, category, unit_price, quantity
    FROM staging.flat_sales
    WHERE org_id = $1
      AND NOT EXISTS (SELECT 1 FROM staging.flat_sales WHERE org_id = $2)`],
  ["categories", `
    INSERT INTO categories (org_id, name)
    SELECT $2, name FROM categories WHERE org_id = $1
    ON CONFLICT (org_id, name) DO NOTHING`],
  ["customers", `
    INSERT INTO customers (org_id, name, email, city)
    SELECT $2, name, email, city FROM customers WHERE org_id = $1
    ON CONFLICT (org_id, email) DO NOTHING`],
  ["products", `
    INSERT INTO products (org_id, name, category_id, list_price)
    SELECT $2, p.name, tc.category_id, p.list_price
    FROM products p
    JOIN categories dc ON dc.org_id = $1 AND dc.category_id = p.category_id
    JOIN categories tc ON tc.org_id = $2 AND tc.name = dc.name
    WHERE p.org_id = $1
    ON CONFLICT (org_id, name) DO NOTHING`],
  ["orders", `
    INSERT INTO orders (org_id, order_number, customer_id, order_date)
    SELECT $2, o.order_number, tc.customer_id, o.order_date
    FROM orders o
    JOIN customers dc ON dc.org_id = $1 AND dc.customer_id = o.customer_id
    JOIN customers tc ON tc.org_id = $2 AND tc.email = dc.email
    WHERE o.org_id = $1
    ORDER BY o.order_date, o.order_number
    ON CONFLICT (org_id, order_number) DO NOTHING`],
  ["order_items", `
    INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
    SELECT $2, tor.order_id, i.line_no, tp.product_id, i.quantity, i.unit_price
    FROM order_items i
    JOIN orders   dor ON dor.org_id = $1 AND dor.order_id = i.order_id
    JOIN orders   tor ON tor.org_id = $2 AND tor.order_number = dor.order_number
    JOIN products dp  ON dp.org_id = $1 AND dp.product_id = i.product_id
    JOIN products tp  ON tp.org_id = $2 AND tp.name = dp.name
    WHERE i.org_id = $1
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
  for (const [table, sql] of STEPS) {
    const result = await client.query(sql, [DEMO_ORG, orgId]);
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
