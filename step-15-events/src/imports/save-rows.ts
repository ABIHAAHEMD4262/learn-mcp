import type { Query } from "../db/database";
import { type CheckedRow, checkRow } from "./check-row";
import type { ImportMessage } from "./message";

// Saves one message's rows. Everything here runs inside one forTenant(..., "write") transaction with
// the import's row locked (./consume.ts), so either the whole message is saved or none of it is.
//
// Why a repeated message changes nothing: every row that finished, saved or failed, is in
// import_rows, and rows already there are left out first. If that check were ever wrong, the unique
// index on orders (org_id, import_id, import_row) would still refuse a second copy (0014).

type Failure = { row: number; reason: string };

const DONE_ROWS_SQL = `
  SELECT row_no FROM import_rows WHERE org_id = $1 AND import_id = $2 AND row_no = ANY($3::int[])`;

// One query for all the names in the message, not one for each row. The same matching rules as
// create_order: a customer by exact name or email, a product by exact name, ignoring case.
const CUSTOMERS_SQL = `
  SELECT w.wanted, c.customer_id::text AS id
  FROM unnest($2::text[]) AS w(wanted)
  JOIN customers c ON c.org_id = $1 AND (lower(c.name) = lower(w.wanted) OR lower(c.email) = lower(w.wanted))`;

const PRODUCTS_SQL = `
  SELECT w.wanted, p.product_id::text AS id
  FROM unnest($2::text[]) AS w(wanted)
  JOIN products p ON p.org_id = $1 AND lower(p.name) = lower(w.wanted)`;

// The next free order numbers, in the CSV's order. If someone creates an order at the same moment,
// the UNIQUE (org_id, order_number) constraint refuses one of the two, and ./consume.ts tries again.
const INSERT_ORDERS_SQL = `
  WITH wanted AS (
    SELECT * FROM unnest($3::int[], $4::bigint[], $5::date[]) AS w(import_row, customer_id, order_date)
  ),
  numbered AS (
    SELECT w.*, (last.n + row_number() OVER (ORDER BY w.import_row))::text AS number
    FROM wanted w,
         (SELECT COALESCE(max(substring(order_number FROM '^SO-(\\d+)$')::int), 0) AS n FROM orders WHERE org_id = $1) AS last
  )
  INSERT INTO orders (org_id, order_number, customer_id, order_date, import_id, import_row)
  SELECT $1, 'SO-' || lpad(number, greatest(5, length(number)), '0'), customer_id, order_date, $2, import_row
  FROM numbered
  RETURNING order_id::text AS id, import_row, order_number`;

// Each imported order has one line. Its price is the CSV's, or today's list price if that was empty.
const INSERT_LINES_SQL = `
  INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
  SELECT $1, w.order_id, 1, w.product_id, w.quantity, COALESCE(w.unit_price, p.list_price)
  FROM unnest($2::bigint[], $3::bigint[], $4::int[], $5::numeric[]) AS w(order_id, product_id, quantity, unit_price)
  JOIN products p ON p.org_id = $1 AND p.product_id = w.product_id
  RETURNING order_id`;

const INSERT_RESULTS_SQL = `
  INSERT INTO import_rows (org_id, import_id, row_no, outcome, reason)
  SELECT $1, $2, w.row_no, CASE WHEN w.reason IS NULL THEN 'saved' ELSE 'failed' END, w.reason
  FROM unnest($3::int[], $4::text[]) AS w(row_no, reason)
  ON CONFLICT (org_id, import_id, row_no) DO NOTHING`;

// name (as written in the CSV) -> the IDs it matches.
async function idsByName(query: Query, sql: string, orgId: string, names: string[]): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>();
  for (const { wanted, id } of await query<{ wanted: string; id: string }>(sql, [orgId, [...new Set(names)]])) {
    found.set(wanted, [...(found.get(wanted) ?? []), id]);
  }
  return found;
}

// Returns the numbers of the orders it saved.
export async function saveRows(query: Query, orgId: string, importId: string, rows: ImportMessage["rows"]): Promise<string[]> {
  const done = new Set((await query<{ row_no: number }>(DONE_ROWS_SQL, [orgId, importId, rows.map((r) => r.row)])).map((r) => r.row_no));

  const failures: Failure[] = [];
  const checked: CheckedRow[] = [];
  for (const row of rows) {
    if (done.has(row.row)) continue;
    const result = checkRow(row);
    if ("reason" in result) failures.push(result);
    else checked.push(result);
  }

  // Row-level security shows only this company's customers and products, so a name that exists only
  // in another company fails exactly like a made-up one.
  const customers = await idsByName(query, CUSTOMERS_SQL, orgId, checked.map((r) => r.customer));
  const products = await idsByName(query, PRODUCTS_SQL, orgId, checked.map((r) => r.product));
  const good: (CheckedRow & { customerId: string; productId: string })[] = [];
  for (const r of checked) {
    const [customerId, otherCustomer] = customers.get(r.customer) ?? [];
    const [productId, otherProduct] = products.get(r.product) ?? [];
    if (!customerId) failures.push({ row: r.row, reason: `No customer "${r.customer}" in your company. Use an existing customer's exact name or email.` });
    else if (otherCustomer) failures.push({ row: r.row, reason: `More than one customer is called "${r.customer}". Use the customer's email instead.` });
    else if (!productId) failures.push({ row: r.row, reason: `No product "${r.product}" in your company. Use an existing product's exact name.` });
    else if (otherProduct) failures.push({ row: r.row, reason: `More than one product matches "${r.product}".` });
    else good.push({ ...r, customerId, productId });
  }

  let orderNumbers: string[] = [];
  if (good.length > 0) {
    const orders = await query<{ id: string; import_row: number; order_number: string }>(INSERT_ORDERS_SQL, [
      orgId, importId, good.map((r) => r.row), good.map((r) => r.customerId), good.map((r) => r.orderDate),
    ]);
    const orderIds = new Map(orders.map((o) => [o.import_row, o.id]));
    const lines = await query(INSERT_LINES_SQL, [
      orgId, good.map((r) => orderIds.get(r.row)), good.map((r) => r.productId), good.map((r) => r.quantity), good.map((r) => r.unitPrice),
    ]);
    // An order without its line must never be saved: throwing undoes the whole message.
    if (orders.length !== good.length || lines.length !== good.length) throw new Error("Not every imported order was written.");
    orderNumbers = orders.map((o) => o.order_number);
  }
  await recordResults(query, orgId, importId, [...good.map((r) => ({ row: r.row, reason: null })), ...failures]);
  return orderNumbers;
}

// Records how rows ended. A row that already has a result keeps it.
export async function recordResults(query: Query, orgId: string, importId: string, results: { row: number; reason: string | null }[]): Promise<void> {
  if (results.length === 0) return;
  await query(INSERT_RESULTS_SQL, [orgId, importId, results.map((r) => r.row), results.map((r) => r.reason)]);
}
