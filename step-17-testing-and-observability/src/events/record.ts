import { DEFAULT_SETTINGS } from "../company/settings";
import type { Query } from "../db/database";
import type { z } from "zod";
import type { TenantContext } from "../tenant";
import { publishAfterCommit } from "./queue";
import { EVENTS, type EventName, type OrderCreated, type SalesThresholdReached } from "./definitions";

// Writes events into the outbox (db/migrations/0017). Everything here runs inside the caller's
// forTenant(..., "write") transaction, the one that saves the orders. That is the whole idea of an
// outbox: the order and its event are saved together, or neither is.

type Cause = Pick<TenantContext, "orgId" | "userId" | "requestId">;

// One company's events are written one transaction at a time, until COMMIT. Two reasons:
// - Numbers: without it, event 8 could become visible before event 7, and an app that had already read
//   up to 8 would never see 7.
// - The target: two orders saved at the same moment could each miss the other's amount, and neither
//   would notice that the month reached its target.
// It must be a statement of its own: the next one then sees what the transaction before it saved.
const LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('events:' || $1, 0))`;

// The target is the one in the company's playbook (step 10), which an admin sets with
// update_company_playbook. No playbook, or no target in it: no sales.threshold_reached events.
const SETTINGS_SQL = `
  SELECT (SELECT trim(currency) FROM company_settings WHERE org_id = $1) AS currency,
         (SELECT monthly_sales_target::float8 FROM company_playbook WHERE org_id = $1) AS target`;

// The months these new orders belong to, where the month was below the target without them and is at
// the target or above it with them.
const TARGETS_REACHED_SQL = `
  WITH months AS (
    SELECT DISTINCT date_trunc('month', order_date)::date AS first_day
    FROM orders WHERE org_id = $1 AND order_number = ANY($2::text[])
  ),
  sales AS (
    SELECT m.first_day,
           sum(round(i.quantity * i.unit_price, 2)) AS total,
           COALESCE(sum(round(i.quantity * i.unit_price, 2)) FILTER (WHERE o.order_number = ANY($2::text[])), 0) AS added
    FROM months m
    JOIN orders o ON o.org_id = $1 AND o.order_date >= m.first_day AND o.order_date < (m.first_day + interval '1 month')::date
    JOIN order_items i ON i.org_id = $1 AND i.order_id = o.order_id
    GROUP BY m.first_day
  )
  SELECT to_char(s.first_day, 'YYYY-MM') AS month, s.total::float8 AS total
  FROM sales s JOIN company_playbook c ON c.org_id = $1
  WHERE s.total >= c.monthly_sales_target AND s.total - s.added < c.monthly_sales_target
  ORDER BY s.first_day`;

// ON CONFLICT: this month already reached this very target (the target was changed and changed back).
const INSERT_EVENT_SQL = `
  INSERT INTO event_outbox (org_id, event_no, event_id, name, data, created_by, request_id)
  SELECT $1, COALESCE(max(event_no), 0) + 1, $2, $3, $4::jsonb, $5, $6 FROM event_outbox WHERE org_id = $1
  ON CONFLICT (org_id, (data ->> 'month'), (data ->> 'threshold')) WHERE name = 'sales.threshold_reached' DO NOTHING
  RETURNING event_no`;

async function addEvent(query: Query, cause: Cause, name: EventName, data: object): Promise<boolean> {
  // An event that doesn't fit its own schema is a bug, and it must not go out to apps.
  const checked = EVENTS[name].data.parse(data);
  const rows = await query(INSERT_EVENT_SQL, [cause.orgId, crypto.randomUUID(), name, JSON.stringify(checked), cause.userId, cause.requestId]);
  return rows.length > 0;
}

export type NewOrders = {
  // The numbers of the orders this transaction has just saved.
  orderNumbers: string[];
  // Set for a single order, which gets an order.created event. An import leaves it out: its rows
  // count towards the target, but don't send an event each.
  created?: { orderNumber: string; customer: string; total: number };
};

// Records what these new orders caused, and asks the queue to publish it after the COMMIT. Returns how
// many events were written.
export async function recordEvents(query: Query, cause: Cause, orders: NewOrders): Promise<number> {
  if (orders.orderNumbers.length === 0) return 0;
  await query(LOCK_SQL, [cause.orgId]);
  const [settings] = await query<{ currency: string | null; target: number | null }>(SETTINGS_SQL, [cause.orgId]);
  const currency = settings?.currency ?? DEFAULT_SETTINGS.currency;

  let written = 0;
  if (orders.created) {
    const { orderNumber, customer, total } = orders.created;
    // Cut a very long name: an event must never be the reason an order can't be saved.
    const data: z.infer<typeof OrderCreated> = { orderNumber, customer: customer.slice(0, 200), total, currency };
    if (await addEvent(query, cause, "order.created", data)) written++;
  }
  const threshold = settings?.target;
  if (threshold) {
    for (const { month, total } of await query<{ month: string; total: number }>(TARGETS_REACHED_SQL, [cause.orgId, orders.orderNumbers])) {
      const data: z.infer<typeof SalesThresholdReached> = { month, total, threshold, currency };
      if (await addEvent(query, cause, "sales.threshold_reached", data)) written++;
    }
  }
  if (written > 0) await publishAfterCommit(cause);
  return written;
}
