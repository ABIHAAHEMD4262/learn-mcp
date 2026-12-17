import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant";
import { forTenant } from "../db/database";
import { type CreatedOrder, OrderProblem, insertOrder } from "../sales/create-order";
import { databaseUnavailable, toolError, toolResult } from "./result";

const MAX_LINES = 50;
const MAX_QUANTITY = 10_000;
// Two people creating orders at the same moment can pick the same next number; one then retries.
const NUMBER_ATTEMPTS = 3;

const today = () => new Date().toISOString().slice(0, 10);

const CreateOrderInput = z.object({
  customer: z
    .string()
    .trim()
    .min(1, { error: "Give the customer's exact name or email." })
    .max(200, { error: "Too long for a customer name or email." })
    .describe("The customer's exact name or email, as it appears in list_orders. Not case-sensitive."),
  orderDate: z
    .iso.date({ error: "Use a date in YYYY-MM-DD form, for example 2026-12-10." })
    .optional()
    .describe("The order's date, YYYY-MM-DD. Leave it out for today. Can't be in the future."),
  items: z
    .array(
      z.object({
        product: z
          .string()
          .trim()
          .min(1, { error: "Each line needs a product name." })
          .max(200, { error: "Too long for a product name." })
          .describe("The product's exact name. Not case-sensitive."),
        quantity: z
          .number({ error: `Quantity must be a whole number from 1 to ${MAX_QUANTITY}.` })
          .int({ error: `Quantity must be a whole number from 1 to ${MAX_QUANTITY}.` })
          .min(1, { error: "Quantity must be at least 1." })
          .max(MAX_QUANTITY, { error: `Quantity can be at most ${MAX_QUANTITY}.` }),
      }),
    )
    .min(1, { error: "An order needs at least one line." })
    .max(MAX_LINES, { error: `An order can have at most ${MAX_LINES} lines.` })
    .describe("The order lines: which products and how many of each. Each product at most once."),
});

const CreateOrderOutput = z.object({
  orderNumber: z.string(),
  orderDate: z.string(),
  customer: z.string(),
  lines: z.array(
    z.object({
      lineNo: z.number().int(),
      product: z.string(),
      quantity: z.number().int(),
      unitPrice: z.number().describe("The product's list price at the moment the order was created, copied onto the line."),
      lineTotal: z.number(),
    }),
  ),
  total: z.number(),
});

const isNumberClash = (error: unknown) =>
  typeof error === "object" && error !== null && (error as { code?: string }).code === "23505";

export function registerCreateOrder(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Record a new sales order for an existing customer of the signed-in user's company, with one or more product lines. " +
        "Each line's price is the product's current list price. The order and all its lines are saved together, or not at all. " +
        "Only call this when the user has clearly asked to create the order and confirmed the customer, products and quantities; each call creates a new order. " +
        "If any of those is missing or unsure, use open_order_form instead, so the user picks them in a form.",
      inputSchema: CreateOrderInput,
      outputSchema: CreateOrderOutput,
      // Not read-only: it adds rows. Not destructive: it never changes or removes existing ones.
      // Not idempotent: calling it twice creates two orders.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer, orderDate, items }) => {
      const date = orderDate ?? today();
      if (date > today()) return toolError(`The order date ${date} is in the future. Use today (${today()}) or an earlier date.`);

      const seen = new Set<string>();
      const repeated = items.map((i) => i.product.toLowerCase()).filter((p) => seen.has(p) || !seen.add(p));
      if (repeated.length > 0) {
        return toolError(`Each product may appear on only one line. Combine the quantities for: ${[...new Set(repeated)].join(", ")}.`);
      }

      let order: CreatedOrder | undefined;
      for (let attempt = 1; !order; attempt++) {
        try {
          // The company comes from the verified tenant, never from the arguments.
          order = await forTenant(tenant, (query) => insertOrder(query, tenant.orgId, { customer, orderDate: date, items }), "write");
        } catch (error) {
          if (error instanceof OrderProblem) return toolError(error.message);
          if (isNumberClash(error) && attempt < NUMBER_ATTEMPTS) continue;
          return databaseUnavailable(error, "the order was not saved (nothing was written)");
        }
      }

      const summary =
        `Created order ${order.orderNumber} for ${order.customer} on ${order.orderDate}, total ${order.total.toFixed(2)}:\n` +
        order.lines.map((l) => `- ${l.quantity} × ${l.product} at ${l.unitPrice.toFixed(2)} = ${l.lineTotal.toFixed(2)}`).join("\n");
      return toolResult(summary, order);
    },
  );
}
