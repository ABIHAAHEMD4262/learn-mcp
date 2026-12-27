import { Client } from "@neondatabase/serverless";
import type { SalesReport } from "../src/reports/totals.ts";
import { chooseTarget } from "./target.ts";

// Gives a test company on staging things that only it owns, so that scripts/isolation.ts can recognise them
// in another company's answer. Alice's and Bob's companies start with the same sample data, so without these
// a leak would look normal.
//
//   npm run marks -- alice <company-id> <user-id> --target=staging
//   npm run marks -- bob <company-id> <user-id> --target=staging
//
// The user ID is needed because an import can only be seen by the person who started it. Both IDs are in
// staging's sign-in database (D1), in the tables user and member.
//
// None of it touches an order, so the answers in verification/oracle.md stay the same. Safe to run twice.

const args = process.argv.slice(2);
const [name, orgId, userId] = args.filter((a) => !a.startsWith("--"));
if ((name !== "alice" && name !== "bob") || !orgId || !userId) throw new Error("Usage: npm run marks -- alice|bob <company-id> <user-id> --target=staging");
const target = chooseTarget(args);
if (target.environment !== "staging") throw new Error("Marks are for the test companies on staging only. Add --target=staging.");

// The same words and IDs as in scripts/isolation.ts.
const mark = `ONLY-${name.toUpperCase()}`;
const id = (kind: 1 | 2) => `${name === "alice" ? "a11ce000" : "b0b00000"}-0000-4000-8000-00000000000${kind}`;

// A made-up report with the shape of a real one (SalesReport in src/reports/totals.ts).
const report = {
  year: 2020, orders: 1, revenue: 9.99, averageOrderValue: 9.99,
  months: [{ month: "2020-01", orders: 1, revenue: 9.99 }],
  topProducts: [{ product: `${mark} lantern`, units: 1, revenue: 9.99 }],
  otherProducts: { count: 0, revenue: 0 },
  topCustomers: [{ customer: `${mark} customer`, city: `${mark} city`, orders: 1, revenue: 9.99 }],
  otherCustomers: { count: 0, revenue: 0 },
} satisfies SalesReport;

const client = new Client(target.url);
await client.connect();
try {
  await client.query("BEGIN");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  const { rows } = await client.query("SELECT category_id FROM categories WHERE org_id = $1 ORDER BY name LIMIT 1", [orgId]);
  if (rows.length === 0) throw new Error("This company has no data on staging. Run npm run db:seed for it first.");
  await client.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, $4) ON CONFLICT (org_id, email) DO NOTHING", [
    orgId, `${mark} customer`, `${mark.toLowerCase()}@isolation.example`, `${mark} city`,
  ]);
  await client.query("INSERT INTO products (org_id, name, category_id, list_price, description) VALUES ($1, $2, $3, 9.99, $4) ON CONFLICT (org_id, name) DO NOTHING", [
    orgId, `${mark} lantern`, rows[0].category_id, "A small lantern for camping at night.",
  ]);
  await client.query(
    `INSERT INTO imports (org_id, import_id, created_by, total_rows, status, ended_at) VALUES ($1, $2, $3, 1, 'finished', now())
     ON CONFLICT (org_id, import_id) DO UPDATE SET created_by = EXCLUDED.created_by`,
    [orgId, id(1), userId],
  );
  await client.query("INSERT INTO import_rows (org_id, import_id, row_no, outcome, reason) VALUES ($1, $2, 2, 'failed', $3) ON CONFLICT DO NOTHING", [orgId, id(1), `${mark} reason`]);
  await client.query(
    `INSERT INTO reports (org_id, report_id, created_by, report_year, status, report, saved_at, ended_at, approved_by)
     VALUES ($1, $2, $3, 2020, 'published', $4, now(), now(), $3)
     ON CONFLICT (org_id, report_id) DO UPDATE SET created_by = EXCLUDED.created_by, approved_by = EXCLUDED.approved_by, report = EXCLUDED.report`,
    [orgId, id(2), userId, JSON.stringify(report)],
  );
  await client.query("COMMIT");
  console.log(`${name}'s company on ${target.branch} now has its own customer, product, import and report.`);
} catch (error) {
  await client.query("ROLLBACK");
  throw error;
} finally {
  await client.end();
}
