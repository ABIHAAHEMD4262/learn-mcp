import type { Query } from "../db/database";

// The writes behind create_order and submit_draft, called through saveOrder (./save-order.ts). Everything here runs inside one forTenant(..., "write") transaction,
// so if any step fails (a name that isn't found, a constraint, a lost connection) nothing at all
// is saved: never an order without its lines, or half its lines.
//
// Customers and products are found by name (or a customer by email), as a user would say them,
// never by an internal ID. Row-level security only shows the caller's company's rows, so a name
// that exists only in another company gets exactly the same "not found" as a made-up one: the
// error never reveals that another company has such a customer or product.

export type NewOrder = {
  customer: string;
  orderDate: string;
  items: { product: string; quantity: number }[];
};

export type CreatedOrder = {
  orderNumber: string;
  orderDate: string;
  customer: string;
  lines: { lineNo: number; product: string; quantity: number; unitPrice: number; lineTotal: number }[];
  total: number;
};

// A problem with what the caller asked for. The tool turns it into a clear, recoverable error.
export class OrderProblem extends Error {}

// The order an earlier submit of this draft saved, or null. The same shape as a new order.
export async function findOrderByDraft(query: Query, orgId: string, draftId: string): Promise<CreatedOrder | null> {
  const rows = await query<{
    order_number: string; order_date: string; customer: string;
    line_no: number; product: string; quantity: number; unit_price: number; line_total: number;
  }>(
    `SELECT o.order_number, to_char(o.order_date, 'YYYY-MM-DD') AS order_date, c.name AS customer,
            i.line_no::int, p.name AS product, i.quantity,
            i.unit_price::float8 AS unit_price, round(i.quantity * i.unit_price, 2)::float8 AS line_total
     FROM orders o
     JOIN customers c   ON c.org_id = $1 AND c.customer_id = o.customer_id
     JOIN order_items i ON i.org_id = $1 AND i.order_id = o.order_id
     JOIN products p    ON p.org_id = $1 AND p.product_id = i.product_id
     WHERE o.org_id = $1 AND o.draft_id = $2
     ORDER BY i.line_no`,
    [orgId, draftId],
  );
  const first = rows[0];
  if (!first) return null;
  return {
    orderNumber: first.order_number,
    orderDate: first.order_date,
    customer: first.customer,
    lines: rows.map((l) => ({ lineNo: l.line_no, product: l.product, quantity: l.quantity, unitPrice: l.unit_price, lineTotal: l.line_total })),
    total: Math.round(rows.reduce((sum, l) => sum + l.line_total, 0) * 100) / 100,
  };
}

// draftId is set only by submit_draft (db/migrations/0013).
export async function insertOrder(query: Query, orgId: string, order: NewOrder, draftId?: string): Promise<CreatedOrder> {
  // 1. The customer: an exact name or email, ignoring case.
  const customers = await query<{ customer_id: string; name: string; email: string }>(
    `SELECT customer_id::text, name, email FROM customers
     WHERE org_id = $1 AND (lower(name) = lower($2) OR lower(email) = lower($2))
     ORDER BY name LIMIT 5`,
    [orgId, order.customer],
  );
  if (customers.length === 0) {
    throw new OrderProblem(
      `No customer named "${order.customer}" in your company. Use the exact name or email of an existing customer (list_orders shows customer names).`,
    );
  }
  if (customers.length > 1) {
    const emails = customers.map((c) => c.email).join(", ");
    throw new OrderProblem(`More than one customer matches "${order.customer}". Use one of these emails instead: ${emails}.`);
  }
  const customer = customers[0]!;

  // 2. The products: each an exact name, ignoring case.
  const names = order.items.map((item) => item.product);
  const products = await query<{ wanted: string; product_id: string; name: string }>(
    `SELECT w.wanted, p.product_id::text, p.name
     FROM unnest($2::text[]) AS w(wanted)
     JOIN products p ON p.org_id = $1 AND lower(p.name) = lower(w.wanted)`,
    [orgId, names],
  );
  const missing = names.filter((name) => !products.some((p) => p.wanted === name));
  if (missing.length > 0) {
    throw new OrderProblem(
      `No product named ${missing.map((m) => `"${m}"`).join(", ")} in your company. Use exact product names (get_sales_summary with groupBy "product" lists them). Nothing was saved.`,
    );
  }
  const ambiguous = names.filter((name) => products.filter((p) => p.wanted === name).length > 1);
  if (ambiguous.length > 0) {
    throw new OrderProblem(`More than one product matches ${ambiguous.map((a) => `"${a}"`).join(", ")}. Use the exact spelling, including capitals.`);
  }

  // 3. The order itself, with the next free number (SO-00261 after SO-00260). The UNIQUE
  //    (org_id, order_number) constraint catches two orders created at the same moment; saveOrder
  //    then simply tries again.
  const [created] = await query<{ order_id: string; order_number: string }>(
    `INSERT INTO orders (org_id, order_number, customer_id, order_date, draft_id)
     SELECT $1, 'SO-' || lpad(n, greatest(5, length(n)), '0'), $2, $3::date, $4::text
     FROM (SELECT (COALESCE(max(substring(order_number FROM '^SO-(\\d+)$')::int), 0) + 1)::text AS n
           FROM orders WHERE org_id = $1) AS next
     RETURNING order_id::text, order_number`,
    [orgId, customer.customer_id, order.orderDate, draftId ?? null],
  );
  if (!created) throw new Error("The order row was not returned after INSERT.");

  // 4. Its lines. unit_price is copied from the product's list_price right now, in this same
  //    transaction (the step 5 design): a later price change must never rewrite a past order.
  const productIds = order.items.map((item) => products.find((p) => p.wanted === item.product)!.product_id);
  const lines = await query<{ line_no: number; product: string; quantity: number; unit_price: number; line_total: number }>(
    `WITH wanted AS (
       SELECT * FROM unnest($3::bigint[], $4::int[]) WITH ORDINALITY AS w(product_id, quantity, line_no)
     ),
     inserted AS (
       INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       SELECT $1, $2, w.line_no, w.product_id, w.quantity, p.list_price
       FROM wanted w
       JOIN products p ON p.org_id = $1 AND p.product_id = w.product_id
       RETURNING line_no, product_id, quantity, unit_price
     )
     SELECT i.line_no::int, p.name AS product, i.quantity,
            i.unit_price::float8 AS unit_price, round(i.quantity * i.unit_price, 2)::float8 AS line_total
     FROM inserted i
     JOIN products p ON p.org_id = $1 AND p.product_id = i.product_id
     ORDER BY i.line_no`,
    [orgId, created.order_id, productIds, order.items.map((item) => item.quantity)],
  );
  // Every line must have been written; anything less rolls the whole order back.
  if (lines.length !== order.items.length) throw new Error("Not every order line was written.");

  const total = Math.round(lines.reduce((sum, l) => sum + l.line_total, 0) * 100) / 100;
  return {
    orderNumber: created.order_number,
    orderDate: order.orderDate,
    customer: customer.name,
    lines: lines.map((l) => ({ lineNo: l.line_no, product: l.product, quantity: l.quantity, unitPrice: l.unit_price, lineTotal: l.line_total })),
    total,
  };
}
