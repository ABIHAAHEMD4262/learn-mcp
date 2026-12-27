import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { canRead } from "../auth/scopes";
import type { TenantContext } from "../tenant";
import { Currency, currencyOf } from "../company/settings";
import { forTenant } from "../db/database";
import { PeriodInput, PeriodOutput, checkPeriod, describePeriod } from "../sales/period";
import { QUESTIONS, ROW_CAP, type Row } from "../sales/questions";
import { WIDGETS } from "../widgets";
import { databaseUnavailable, toolError, toolResult } from "./result";

const DEFAULT_TOP = 10;
const MAX_TOP = 25;

// Each grouping runs a reviewed query (src/sales/questions.ts). Months come back in order (at most ROW_CAP of them); products
// and customers come back ranked by revenue, top N only, with the rest summed as "everything else".
const GROUPINGS = {
  month: { question: QUESTIONS.monthly_revenue, label: "month", ranked: false },
  product: { question: QUESTIONS.top_products, label: "product", ranked: true },
  customer: { question: QUESTIONS.best_customers, label: "customer", ranked: true },
} as const;
type Grouping = keyof typeof GROUPINGS;
const GROUPING_NAMES = Object.keys(GROUPINGS) as [Grouping, ...Grouping[]];

const SummaryInput = z.object({
  groupBy: z
    .enum(GROUPING_NAMES, { error: `Unknown grouping. Use one of: ${GROUPING_NAMES.join(", ")}.` })
    .describe("How to break the totals down: by month, by product or by customer."),
  ...PeriodInput,
  top: z
    .number({ error: `Must be a whole number from 1 to ${MAX_TOP}.` })
    .int({ error: `Must be a whole number from 1 to ${MAX_TOP}.` })
    .min(1, { error: "Too small. Use at least 1." })
    .max(MAX_TOP, { error: `Too large. Use at most ${MAX_TOP}.` })
    .default(DEFAULT_TOP)
    .describe(`For product and customer: how many of the biggest to list; the rest are summed together. Defaults to ${DEFAULT_TOP}. Ignored for month.`),
});

const Cell = z.union([z.string(), z.number(), z.null()]);

const SummaryOutput = z.object({
  groupBy: z.enum(GROUPING_NAMES),
  currency: Currency,
  period: PeriodOutput,
  totals: z.object({
    orders: z.number().int(),
    revenue: z.number(),
    averageOrderValue: z.number(),
  }),
  groups: z.array(z.record(z.string(), Cell)).describe("One row per month (in order), or the top products or customers by revenue."),
  otherRevenue: z.number().describe("Revenue not shown in groups (the products or customers outside the top). 0 for month."),
  truncated: z.boolean().describe(`True when there were more than ${ROW_CAP} months and only the first ${ROW_CAP} are shown.`),
});

type Totals = { orders: number; revenue: number; average_order_value: number };

export function registerGetSalesSummary(server: McpServer, tenant: TenantContext): void {
  // Step 09: registerAppTool links the result to the SalesChart widget (_meta.ui.resourceUri).
  // A host without MCP Apps ignores it and shows the text summary, exactly as before.
  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Totals for the signed-in user's company's sales, optionally for a date range: the number of orders, revenue and average order value, broken down by month, by product or by customer. " +
        "Choose this when the user asks how sales are going, wants a trend, a comparison or a ranking, or asks for a chart or graph: 'how did we do each month this year', 'chart our sales', 'what sells best', 'who are our biggest customers'. " +
        "Use groupBy month for trends over time, product for what sells, customer for who buys. " +
        "Amounts are in the currency it names. Use the totals it returns: don't add up, average or work out percentages from the rows yourself. " +
        "Not for seeing individual orders (use list_orders, which shows a table) or entering a new order (use open_order_form). " +
        "Where the chat supports it, the user sees the result as a bar chart they can switch between month, product and customer, so describe the main points rather than repeating every number.",
      // registerAppTool passes this on to registerTool, but its type does not list it, hence the spread.
      ...{ scopeChallenge: canRead },
      inputSchema: SummaryInput,
      outputSchema: SummaryOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.salesChart.uri } },
    },
    async ({ groupBy, from, to, top }) => {
      const backwards = checkPeriod(from, to);
      if (backwards) return toolError(backwards);

      const grouping = GROUPINGS[groupBy];
      // The company comes from the verified tenant, never from the arguments.
      const base: unknown[] = [tenant.orgId, from ?? null, to ?? null];
      const groupParams = grouping.ranked ? [...base, top] : base;

      let groups: Row[];
      let totals: Totals;
      let currency: string;
      try {
        // Both queries in one transaction, so the groups and the totals see the same data.
        const [groupRows, totalRows, money] = await forTenant(tenant, async (query) => [
          await query<Row>(grouping.question.sql, groupParams),
          await query<Totals>(QUESTIONS.average_order_value.sql, base),
          await currencyOf(query, tenant.orgId),
        ] as const);
        currency = money;
        groups = groupRows;
        totals = totalRows[0] ?? { orders: 0, revenue: 0, average_order_value: 0 };
      } catch (error) {
        return databaseUnavailable(error, "the sales summary could not be made");
      }

      // Months ask for ROW_CAP + 1 rows, so one extra row means there were more.
      const truncated = !grouping.ranked && groups.length > ROW_CAP;
      if (truncated) groups = groups.slice(0, ROW_CAP);

      const shown = groups.reduce((sum, g) => sum + Number(g.revenue ?? 0), 0);
      // Rounded to cents, so a float sum like 0.30000000000000004 never reaches the user.
      const otherRevenue = grouping.ranked ? Math.max(0, Math.round((totals.revenue - shown) * 100) / 100) : 0;

      const period = describePeriod(from, to);
      const header =
        `Sales ${period}: ${totals.orders} orders, revenue ${totals.revenue.toFixed(2)}, ` +
        `average order ${totals.average_order_value.toFixed(2)}. Amounts are in ${currency}.`;
      const body =
        groups.length === 0
          ? "No sales in this period."
          : `By ${grouping.label}${grouping.ranked ? ` (top ${groups.length} by revenue)` : ""}:\n` +
            groups.map((g) => "- " + Object.entries(g).map(([k, v]) => `${k}: ${v ?? "none"}`).join(", ")).join("\n") +
            (otherRevenue > 0 ? `\n- everything else: revenue ${otherRevenue.toFixed(2)}` : "") +
            (truncated ? `\n(Only the first ${ROW_CAP} months. Try a shorter date range.)` : "");

      return toolResult(`${header}\n${body}`, {
        groupBy,
        currency,
        period: { from: from ?? null, to: to ?? null },
        totals: { orders: totals.orders, revenue: totals.revenue, averageOrderValue: totals.average_order_value },
        groups,
        otherRevenue,
        truncated,
      });
    },
  );
}
