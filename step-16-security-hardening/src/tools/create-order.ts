import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { canWrite } from "../auth/scopes";
import type { TenantContext } from "../tenant";
import { TenantRoutingError } from "../tenant/router";
import { OrderProblem } from "../sales/create-order";
import { MAX_QUANTITY } from "../sales/limits";
import { describeOrder, saveOrder } from "../sales/save-order";
import { databaseUnavailable, toolError, toolResult } from "./result";
import { refuseOverLimit } from "./write-limit";

const MAX_LINES = 50;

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

export const CreateOrderOutput = z.object({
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

export function registerCreateOrder(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Record a new sales order for an existing customer of the signed-in user's company, with one or more product lines. " +
        "Each line's price is the product's current list price. The order and all its lines are saved together, or not at all. " +
        "Only call this when the user has clearly asked to create the order and confirmed the customer, products and quantities; each call creates a new order. " +
        "If any of those is missing or unsure, use open_order_form instead, so the user picks them in a form, or add_to_draft to build the order over several messages.",
      scopeChallenge: canWrite,
      inputSchema: CreateOrderInput,
      outputSchema: CreateOrderOutput,
      // Not read-only: it adds rows. Not destructive: it never changes or removes existing ones.
      // Not idempotent: calling it twice creates two orders.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer, orderDate, items }) => {
      const refusal = await refuseOverLimit(tenant);
      if (refusal) return refusal;
      try {
        const { order } = await saveOrder(tenant, { customer, orderDate, items });
        return toolResult(`Created ${describeOrder(order)}`, order);
      } catch (error) {
        if (error instanceof OrderProblem) return toolError(error.message);
        if (error instanceof TenantRoutingError) return databaseUnavailable(error, "the order was not saved");
        // The connection may have broken just after the order was saved, so don't claim it wasn't:
        // the model would create it again. (A draft has an ID to check, so submit_draft can retry.)
        return databaseUnavailable(error, "we can't tell whether the order was saved. Check list_orders first, and create the order again only if it isn't there");
      }
    },
  );
}
