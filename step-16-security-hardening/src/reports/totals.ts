import type { Query } from "../db/database";

// The numbers in a sales report. Postgres adds up each page of orders, and this file adds the pages
// together. Money is counted in whole cents, so adding never gives 0.30000000000000004.

export const ORDERS_PER_PAGE = 500;

// How many products and customers the report names. The rest are added together as "others".
export const TOP = 10;

type Sum = { id: string; count: number; cents: number };

// What one page step saves: subtotals, never the orders. A step's result may be at most 1 MiB.
export type PageTotals = {
  orders: number; // orders on this page, to know if there may be another
  lastOrderId: string | null;
  months: Sum[]; // id: "2026-01", count: orders
  products: Sum[]; // count: units
  customers: Sum[]; // count: orders
};

export type SalesReport = {
  // The year the report begins in. The exact days are on the report's row (period_from, period_to).
  year: number;
  orders: number;
  revenue: number;
  averageOrderValue: number;
  months: { month: string; orders: number; revenue: number }[];
  topProducts: { product: string; units: number; revenue: number }[];
  otherProducts: { count: number; revenue: number };
  topCustomers: { customer: string; city: string; orders: number; revenue: number }[];
  otherCustomers: { count: number; revenue: number };
};

// How big the report is, and the last order that exists when the run begins. Orders added later have a higher ID and are left
// out, so every page belongs to the same moment. "0": there are no orders. $2 and $3 are the first and
// the last day of the report, both included.
export const SIZE_SQL = `
  SELECT count(*)::int AS orders, COALESCE(max(o.order_id), 0)::text AS "lastOrderId"
  FROM orders o
  WHERE o.org_id = $1 AND o.order_date BETWEEN $2::date AND $3::date`;

// One page: the next orders after $4, up to $5, in ID order. Asking twice gives the same page. An
// order counts only if it has lines, as in get_sales_summary, so the two always agree.
export const PAGE_SQL = `
  WITH page AS (
    SELECT o.order_id, o.customer_id, to_char(o.order_date, 'YYYY-MM') AS month
    FROM orders o
    WHERE o.org_id = $1 AND o.order_date BETWEEN $2::date AND $3::date
      AND o.order_id > $4::bigint AND o.order_id <= $5::bigint
    ORDER BY o.order_id
    LIMIT ${ORDERS_PER_PAGE}
  ),
  lines AS (
    SELECT page.*, i.product_id, i.quantity, i.quantity * i.unit_price * 100 AS cents
    FROM page JOIN order_items i ON i.org_id = $1 AND i.order_id = page.order_id
  )
  SELECT (SELECT count(*)::int FROM page) AS orders,
         (SELECT max(order_id)::text FROM page) AS "lastOrderId",
         (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', m.id, 'count', m.n, 'cents', m.cents)), '[]')
          FROM (SELECT month AS id, count(DISTINCT order_id) AS n, sum(cents)::bigint AS cents FROM lines GROUP BY 1) m) AS months,
         (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', p.id, 'count', p.n, 'cents', p.cents)), '[]')
          FROM (SELECT product_id::text AS id, sum(quantity) AS n, sum(cents)::bigint AS cents FROM lines GROUP BY 1) p) AS products,
         (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', c.id, 'count', c.n, 'cents', c.cents)), '[]')
          FROM (SELECT customer_id::text AS id, count(DISTINCT order_id) AS n, sum(cents)::bigint AS cents FROM lines GROUP BY 1) c) AS customers`;

const PRODUCT_NAMES_SQL = `
  SELECT p.product_id::text AS id, p.name FROM products p WHERE p.org_id = $1 AND p.product_id = ANY($2::bigint[])`;

const CUSTOMER_NAMES_SQL = `
  SELECT c.customer_id::text AS id, c.name, c.city FROM customers c WHERE c.org_id = $1 AND c.customer_id = ANY($2::bigint[])`;

function addUp(lists: Sum[][]): Sum[] {
  const sums = new Map<string, Sum>();
  for (const { id, count, cents } of lists.flat()) {
    const sum = sums.get(id) ?? { id, count: 0, cents: 0 };
    sums.set(id, { id, count: sum.count + count, cents: sum.cents + cents });
  }
  return [...sums.values()];
}

const totalCents = (sums: Sum[]) => sums.reduce((total, s) => total + s.cents, 0);
const biggestFirst = (a: Sum, b: Sum) => b.cents - a.cents || Number(a.id) - Number(b.id);

// Adds the pages together and looks up the names of the biggest products and customers. It only
// reads, so running it again gives the same report.
export async function buildReport(query: Query, orgId: string, year: number, pages: PageTotals[]): Promise<SalesReport> {
  const months = addUp(pages.map((p) => p.months)).sort((a, b) => a.id.localeCompare(b.id));
  const products = addUp(pages.map((p) => p.products)).sort(biggestFirst);
  const customers = addUp(pages.map((p) => p.customers)).sort(biggestFirst);
  const topProducts = products.slice(0, TOP);
  const topCustomers = customers.slice(0, TOP);

  const productNames = new Map((await query<{ id: string; name: string }>(PRODUCT_NAMES_SQL, [orgId, topProducts.map((p) => p.id)])).map((p) => [p.id, p.name]));
  const customerNames = new Map(
    (await query<{ id: string; name: string; city: string }>(CUSTOMER_NAMES_SQL, [orgId, topCustomers.map((c) => c.id)])).map((c) => [c.id, c]),
  );

  const orders = months.reduce((total, m) => total + m.count, 0);
  const cents = totalCents(months);
  return {
    year,
    orders,
    revenue: cents / 100,
    averageOrderValue: orders === 0 ? 0 : Math.round(cents / orders) / 100,
    months: months.map((m) => ({ month: m.id, orders: m.count, revenue: m.cents / 100 })),
    topProducts: topProducts.map((p) => ({ product: productNames.get(p.id) ?? "Unknown product", units: p.count, revenue: p.cents / 100 })),
    otherProducts: { count: products.length - topProducts.length, revenue: totalCents(products.slice(TOP)) / 100 },
    topCustomers: topCustomers.map((c) => ({
      customer: customerNames.get(c.id)?.name ?? "Unknown customer",
      city: customerNames.get(c.id)?.city ?? "",
      orders: c.count,
      revenue: c.cents / 100,
    })),
    otherCustomers: { count: customers.length - topCustomers.length, revenue: totalCents(customers.slice(TOP)) / 100 },
  };
}
