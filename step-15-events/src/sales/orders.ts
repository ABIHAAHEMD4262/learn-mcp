import { z } from "zod";

// The query behind list_orders, and its page cursor.
//
// Paging is by keyset ("seek"), not by OFFSET: each page asks for orders that come after the last
// one the caller saw, in a fixed order (newest date first, then highest order ID). That stays
// fast on page 500, and an order created while someone is paging can't shift every later page
// by one and make them see a row twice or miss one, which is what OFFSET does.
//
// Parameters, in this order:
//   $1 = the caller's company (org_id), from the verified token, never from tool input
//   $2 = first day (inclusive) or NULL,  $3 = last day (inclusive) or NULL
//   $4 = customer name contains (already escaped for LIKE) or NULL
//   $5 = a product name on the order contains (already escaped for LIKE) or NULL
//   $6, $7 = the cursor: the last order's date and ID, or NULL for the first page
//   $8 = page size + 1 (one extra row tells us whether there is another page)
//
// matching_orders and matching_revenue are totals for the whole filtered list, not the page, so
// the model can say "showing 20 of 260 orders" without paging through everything.
export const LIST_ORDERS_SQL = `
  WITH matching AS (
    SELECT o.order_id, o.order_date, o.order_number, cu.name AS customer,
           count(*)::int AS lines,
           sum(i.quantity)::int AS units,
           round(sum(i.quantity * i.unit_price), 2) AS total
    FROM orders o
    JOIN customers cu  ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
    JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
    WHERE o.org_id = $1
      AND o.order_date BETWEEN COALESCE($2::date, '-infinity') AND COALESCE($3::date, 'infinity')
      AND ($4::text IS NULL OR cu.name ILIKE '%' || $4 || '%' ESCAPE '\\')
      AND ($5::text IS NULL OR EXISTS (
            SELECT 1
            FROM order_items pi
            JOIN products p ON p.org_id = pi.org_id AND p.product_id = pi.product_id
            WHERE pi.org_id = $1 AND pi.order_id = o.order_id
              AND p.name ILIKE '%' || $5 || '%' ESCAPE '\\'))
    GROUP BY o.order_id, o.order_date, o.order_number, cu.name
  )
  SELECT to_char(m.order_date, 'YYYY-MM-DD') AS order_date,
         m.order_id::text AS order_id,
         m.order_number, m.customer, m.lines, m.units,
         m.total::float8 AS total,
         (SELECT count(*) FROM matching)::int AS matching_orders,
         (SELECT COALESCE(round(sum(total), 2), 0) FROM matching)::float8 AS matching_revenue
  FROM matching m
  WHERE $6::date IS NULL OR (m.order_date, m.order_id) < ($6::date, $7::bigint)
  ORDER BY m.order_date DESC, m.order_id DESC
  LIMIT $8`;

export type OrderRow = {
  order_date: string;
  order_id: string;
  order_number: string;
  customer: string;
  lines: number;
  units: number;
  total: number;
  matching_orders: number;
  matching_revenue: number;
};

// A "contains" filter typed by the model is data, not a pattern: % and _ would otherwise act as
// wildcards inside LIKE. Escaping them (and the escape character itself) makes them literal.
export function likeText(value: string | undefined): string | null {
  return value ? value.replace(/[\\%_]/g, (c) => `\\${c}`) : null;
}

// The cursor is the last order's date and ID, as base64url JSON. It is opaque to the model: it
// only passes it back. Decoding checks its shape, so a made-up or damaged cursor gets a clear
// error instead of reaching the SQL. It holds no company: the company always comes from the
// token, so a cursor copied from another company's session finds nothing of theirs.
const CursorShape = z.object({ d: z.iso.date(), id: z.string().regex(/^[1-9]\d{0,17}$/) });
export type Cursor = z.infer<typeof CursorShape>;

export function encodeCursor(row: Pick<OrderRow, "order_date" | "order_id">): string {
  const json = JSON.stringify({ d: row.order_date, id: row.order_id });
  return btoa(json).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function decodeCursor(cursor: string): Cursor | null {
  try {
    const json = atob(cursor.replaceAll("-", "+").replaceAll("_", "/"));
    const parsed = CursorShape.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
