import { forTenant } from "../db/database";
import { recordEvents } from "../events/record";
import type { TenantContext } from "../tenant";
import { type CreatedOrder, type NewOrder, OrderProblem, findOrderByDraft, insertOrder } from "./create-order";

// Checks an order and saves it: the one path to a new order, used by create_order and submit_draft,
// so both follow the same rules.

// Two people creating orders at the same moment can pick the same next number; one then retries.
const ATTEMPTS = 3;

export const today = () => new Date().toISOString().slice(0, 10);

// A unique rule was broken, and trying again will sort it out:
// - the order number: the next attempt picks the next number;
// - the draft ID (0013): another submit of the same draft has just saved it, and the next attempt
//   finds that order.
// Any other broken rule is a real error, so it isn't retried.
const RETRYABLE = new Set(["orders_org_id_order_number_key", "orders_draft_id_key"]);

function isRetryable(error: unknown): boolean {
  const { code, constraint } = (error ?? {}) as { code?: string; constraint?: string };
  return code === "23505" && RETRYABLE.has(constraint ?? "");
}

export type OrderRequest = Omit<NewOrder, "orderDate"> & { orderDate?: string | undefined };
export type SavedOrder = { order: CreatedOrder; alreadySaved: boolean };

// Throws OrderProblem when the request itself is wrong (nothing is saved), or the database's own
// error when it can't be reached. With a draftId, saving the same draft twice returns the first order.
export async function saveOrder(tenant: TenantContext, order: OrderRequest, draftId?: string): Promise<SavedOrder> {
  const orderDate = order.orderDate ?? today();
  if (orderDate > today()) {
    throw new OrderProblem(`The order date ${orderDate} is in the future. Use today (${today()}) or an earlier date.`);
  }

  const seen = new Set<string>();
  const repeated = order.items.map((i) => i.product.toLowerCase()).filter((p) => seen.has(p) || !seen.add(p));
  if (repeated.length > 0) {
    throw new OrderProblem(`Each product may appear on only one line. Combine the quantities for: ${[...new Set(repeated)].join(", ")}.`);
  }

  for (let attempt = 1; ; attempt++) {
    try {
      // The company comes from the verified tenant, never from tool input.
      return await forTenant(
        tenant,
        async (query) => {
          const earlier = draftId ? await findOrderByDraft(query, tenant.orgId, draftId) : null;
          if (earlier) return { order: earlier, alreadySaved: true };
          const saved = await insertOrder(query, tenant.orgId, { ...order, orderDate }, draftId);
          // In the same transaction, so an order and its events are saved together or not at all (step 15).
          await recordEvents(query, tenant, { orderNumbers: [saved.orderNumber], created: saved });
          return { order: saved, alreadySaved: false };
        },
        "write",
      );
    } catch (error) {
      if (isRetryable(error) && attempt < ATTEMPTS) continue;
      throw error;
    }
  }
}

// The order as a few lines of text, for a tool's summary.
export function describeOrder(order: CreatedOrder): string {
  return (
    `order ${order.orderNumber} for ${order.customer} on ${order.orderDate}, total ${order.total.toFixed(2)}:\n` +
    order.lines.map((l) => `- ${l.quantity} × ${l.product} at ${l.unitPrice.toFixed(2)} = ${l.lineTotal.toFixed(2)}`).join("\n")
  );
}
