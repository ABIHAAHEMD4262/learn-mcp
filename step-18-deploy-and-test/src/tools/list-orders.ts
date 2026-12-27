import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { canRead } from "../auth/scopes";
import type { TenantContext } from "../tenant";
import { Currency, currencyOf } from "../company/settings";
import { forTenant } from "../db/database";
import { LIST_ORDERS_SQL, type OrderRow, decodeCursor, encodeCursor, likeText } from "../sales/orders";
import { PeriodInput, PeriodOutput, checkPeriod, describePeriod } from "../sales/period";
import { WIDGETS } from "../widgets";
import { databaseUnavailable, toolError, toolResult } from "./result";

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 50;

const nameFilter = (what: string) =>
  z
    .string()
    .trim()
    .min(1, { error: `Leave ${what} out, or give at least one character.` })
    .max(100, { error: `Too long. Use at most 100 characters of the ${what}.` })
    .optional();

const ListOrdersInput = z.object({
  ...PeriodInput,
  customer: nameFilter("customer name").describe(
    "Only orders from customers whose name contains this text (not case-sensitive), for example 'lakeside'.",
  ),
  product: nameFilter("product name").describe(
    "Only orders with at least one line for a product whose name contains this text (not case-sensitive).",
  ),
  pageSize: z
    .number({ error: `Must be a whole number from 1 to ${MAX_PAGE_SIZE}.` })
    .int({ error: `Must be a whole number from 1 to ${MAX_PAGE_SIZE}.` })
    .min(1, { error: "Too small. Use at least 1." })
    .max(MAX_PAGE_SIZE, { error: `Too large. Use at most ${MAX_PAGE_SIZE}, and page with nextCursor.` })
    .default(DEFAULT_PAGE_SIZE)
    .describe(`Orders per page. Defaults to ${DEFAULT_PAGE_SIZE}, at most ${MAX_PAGE_SIZE}.`),
  cursor: z
    .string()
    .max(200, { error: "That isn't a cursor from list_orders. Leave it out to start from the first page." })
    .optional()
    .describe(
      "Leave out for the first page. For the next page, pass nextCursor from the previous result exactly as it was, with the same filters.",
    ),
});

const OrderOutput = z.object({
  orderNumber: z.string(),
  orderDate: z.string().describe("YYYY-MM-DD"),
  customer: z.string(),
  lines: z.number().int().describe("How many order lines (products) the order has."),
  units: z.number().int(),
  total: z.number().describe("The order's value: quantity times the unit price at the time of sale, summed."),
});

const ListOrdersOutput = z.object({
  currency: Currency,
  period: PeriodOutput,
  filters: z.object({ customer: z.string().nullable(), product: z.string().nullable() }),
  orders: z.array(OrderOutput).describe("This page, newest first."),
  matchingOrders: z.number().int().describe("How many orders match the filters in total, across all pages."),
  matchingRevenue: z.number().describe("The total value of all matching orders, across all pages."),
  nextCursor: z.string().nullable().describe("Pass this as cursor to get the next page. Null when this is the last page."),
});

export function registerListOrders(server: McpServer, tenant: TenantContext): void {
  // Step 09: registerAppTool (the standard MCP Apps helper) is server.registerTool plus
  // _meta.ui.resourceUri, which tells Claude or ChatGPT to show the OrdersTable widget with the result.
  // A host without MCP Apps ignores it and shows the text summary, exactly as before.
  registerAppTool(
    server,
    "list_orders",
    {
      title: "List orders",
      description:
        "List the signed-in user's company's individual orders, newest first, one page at a time, optionally filtered by date range, customer name and product name. " +
        "Choose this when the user wants to see, find or check specific orders: 'show me last week's orders', 'which orders did Lakeside place', 'find orders with mops'. " +
        "Each page also says how many orders match in total and their total value, so never add up the rows yourself. Amounts are in the currency it names. Not for totals, trends or rankings by month, product or customer (use get_sales_summary, which shows a chart), and not for entering a new order (use open_order_form). " +
        "To see more, call again with nextCursor and the same filters. " +
        "Where the chat supports it, the user sees the result as an interactive orders table with a Load more button, so don't repeat every order in your reply: summarise what stands out.",
      // registerAppTool passes this on to registerTool, but its type does not list it, hence the spread.
      ...{ scopeChallenge: canRead },
      inputSchema: ListOrdersInput,
      outputSchema: ListOrdersOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.ordersTable.uri } },
    },
    async ({ from, to, customer, product, pageSize, cursor }) => {
      const backwards = checkPeriod(from, to);
      if (backwards) return toolError(backwards);

      const after = cursor ? decodeCursor(cursor) : null;
      if (cursor && !after) {
        return toolError("That cursor isn't one list_orders gave out. Leave cursor out to start again from the first page.");
      }

      // The company comes from the verified tenant, never from the arguments.
      const params: unknown[] = [
        tenant.orgId,
        from ?? null,
        to ?? null,
        likeText(customer),
        likeText(product),
        after?.d ?? null,
        after?.id ?? null,
        pageSize + 1,
      ];

      let rows: OrderRow[];
      let currency: string;
      try {
        [rows, currency] = await forTenant(tenant, async (query) => [await query<OrderRow>(LIST_ORDERS_SQL, params), await currencyOf(query, tenant.orgId)] as const);
      } catch (error) {
        return databaseUnavailable(error, "the orders could not be listed");
      }

      const hasMore = rows.length > pageSize;
      const page = rows.slice(0, pageSize);
      const last = page.at(-1);
      const nextCursor = hasMore && last ? encodeCursor(last) : null;
      // Every row carries the same totals; with no rows, nothing matched (or this page is past the end).
      const matchingOrders = page[0]?.matching_orders ?? 0;
      const matchingRevenue = page[0]?.matching_revenue ?? 0;

      const filterText = [customer && `customer contains "${customer}"`, product && `product contains "${product}"`]
        .filter(Boolean)
        .join(", ");
      const scope = `${describePeriod(from, to)}${filterText ? `, ${filterText}` : ""}`;
      const summary =
        page.length === 0
          ? `No orders found (${scope}).`
          : `Orders ${scope}: ${matchingOrders} match, worth ${matchingRevenue.toFixed(2)} ${currency} in total. This page shows ${page.length}, newest first:\n` +
            page.map((o) => `- ${o.order_number}, ${o.order_date}, ${o.customer}: ${o.lines} line(s), ${o.units} unit(s), ${o.total.toFixed(2)}`).join("\n") +
            (nextCursor ? "\nMore orders match: call list_orders again with nextCursor to see the next page." : "\nThat's the last page.");

      return toolResult(summary, {
        currency,
        period: { from: from ?? null, to: to ?? null },
        filters: { customer: customer ?? null, product: product ?? null },
        orders: page.map((o) => ({
          orderNumber: o.order_number,
          orderDate: o.order_date,
          customer: o.customer,
          lines: o.lines,
          units: o.units,
          total: o.total,
        })),
        matchingOrders,
        matchingRevenue,
        nextCursor,
      });
    },
  );
}
