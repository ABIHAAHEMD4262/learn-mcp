import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type ReportStatus, readReportStatus } from "../reports/status";
import type { SalesReport } from "../reports/totals";
import type { TenantContext } from "../tenant";
import { databaseUnavailable, toolError, toolResult } from "./result";

// Step 13, prompt 4: how a sales report is going and, once it is built, what it says.

const Input = z.object({
  runId: z
    .uuid({ error: "A run ID looks like 3f2b8c1e-5d4a-4c6b-9e7f-1a2b3c4d5e6f. Leave it out for the latest report." })
    .optional()
    .describe("The ID start_sales_report returned. Leave it out for the latest report the user started."),
});

const Others = z.object({ count: z.number().int(), revenue: z.number() });

const Output = z.object({
  report: z
    .object({
      runId: z.string(),
      year: z.number().int(),
      status: z
        .enum(["running", "ready", "published", "refused", "expired", "failed"])
        .describe(
          "running: still being built. ready: built, waiting for an admin's approval. published: approved, and the whole company can see it. " +
            "refused: stopped, because someone had lost the right to do this. expired: nobody approved it in time. failed: it could not be finished.",
        ),
      currentStep: z.string().describe("What the run is doing now or, if it has stopped, what it was doing then."),
      statusReason: z.string().nullable().describe("Why it was refused, expired or failed."),
      startedAt: z.string(),
      stalled: z.boolean().describe("true: it has been running for over a day, so it will never finish."),
      result: z
        .object({
          orders: z.number().int(),
          revenue: z.number(),
          averageOrderValue: z.number(),
          months: z.array(z.object({ month: z.string(), orders: z.number().int(), revenue: z.number() })),
          topProducts: z.array(z.object({ product: z.string(), units: z.number().int(), revenue: z.number() })),
          otherProducts: Others.describe("Every product not in topProducts, added together."),
          topCustomers: z.array(z.object({ customer: z.string(), city: z.string(), orders: z.number().int(), revenue: z.number() })),
          otherCustomers: Others.describe("Every customer not in topCustomers, added together."),
        })
        .nullable()
        .describe("The report's numbers, once it is built."),
    })
    .nullable()
    .describe("null: the user has not started any report."),
});

function summarize(report: SalesReport): string {
  if (report.orders === 0) return `There were no sales in ${report.year}.`;
  const best = report.months.reduce((a, b) => (b.revenue > a.revenue ? b : a));
  const top = (rows: { name: string; revenue: number }[]) => rows.slice(0, 3).map((r) => `${r.name} (${r.revenue.toFixed(2)})`).join(", ");
  return [
    `${report.year}: ${report.orders} orders, revenue ${report.revenue.toFixed(2)}, average order ${report.averageOrderValue.toFixed(2)}.`,
    `- Best month: ${best.month} (${best.revenue.toFixed(2)})`,
    `- Top products: ${top(report.topProducts.map((p) => ({ name: p.product, revenue: p.revenue })))}`,
    `- Top customers: ${top(report.topCustomers.map((c) => ({ name: c.customer, revenue: c.revenue })))}`,
  ].join("\n");
}

function describe(status: ReportStatus): string {
  const name = `The ${status.year} sales report`;
  const line = status.stalled
    ? `${name} has stopped by itself and will not finish. It was at: ${status.currentStep}. Start a new one.`
    : {
        running: `${name} is still being built. Now: ${status.currentStep}. Check again in about 10 seconds.`,
        ready: `${name} is built and waits for an admin's approval (approve_report). Until then only its starter and the admins can see it.`,
        published: `${name} is approved and published. Everyone in the company can see it.`,
        refused: `${name} was stopped and not published. ${status.statusReason ?? ""}`,
        expired: `${name} was not approved in time, so it was not published. ${status.statusReason ?? ""}`,
        failed: `${name} could not be finished. It was at: ${status.currentStep}. ${status.statusReason ?? ""}`,
      }[status.status].trim();
  return status.report ? `${line}\n${summarize(status.report)}` : line;
}

export function registerGetReportStatus(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "get_report_status",
    {
      title: "Check a sales report",
      description:
        "How a yearly sales report started with start_sales_report is going: its status, the step it is on and, once it is built, its numbers. " +
        "Use it after starting a report, or when the user asks whether a report is ready or what it says. While the status is running, wait about 10 seconds between checks. " +
        "The user can see reports they started and published ones; admins can see all of the company's. Amounts are in the company's currency, which get_company_settings gives. " +
        "Use the totals it returns: don't add them up yourself.",
      inputSchema: Input,
      outputSchema: Output,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ runId }) => {
      let status: ReportStatus | null;
      try {
        status = await readReportStatus(tenant, runId);
      } catch (error) {
        return databaseUnavailable(error, "the report could not be checked. It carries on in the background");
      }
      if (!status) {
        if (runId) return toolError("There is no report with that run ID that you can see. Check the ID, or leave it out for the latest report you started. Until a report is published, only the person who started it and the company's admins can see it.");
        return toolResult("You haven't started any sales reports in this company.", { report: null });
      }
      const { report, ...rest } = status;
      // The year is already in the status.
      const result = report && (({ year: _, ...numbers }) => numbers)(report);
      return toolResult(describe(status), { report: { ...rest, result } });
    },
  );
}
