import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { canWrite } from "../auth/scopes";
import { NotStarted, startReport } from "../reports/start";
import type { TenantContext } from "../tenant";
import { databaseUnavailable, toolError, toolResult } from "./result";
import { refuseOverLimit } from "./write-limit";
import { WIDGETS } from "../widgets";
import { safeError } from "../guard/log";

// Step 13, prompt 4: starts a year's sales report and answers at once. A Workflow builds it in the
// background (src/reports/workflow.ts), and get_report_status says how it is going.

const FIRST_YEAR = 2000;

const Input = z.object({
  year: z
    .number({ error: "Give the year as a number, for example 2025." })
    .int({ error: "Give a whole year, for example 2025." })
    .min(FIRST_YEAR, { error: `Too early. Use a year from ${FIRST_YEAR} on.` })
    .max(2100, { error: "That year is in the future." })
    .describe("The calendar year to report on, for example 2025. For the current year, the report covers the orders so far."),
});

const Output = z.object({
  runId: z.string().describe("Pass this to get_report_status."),
  year: z.number().int(),
  status: z.literal("running"),
});

export function registerStartSalesReport(server: McpServer, tenant: TenantContext): void {
  registerAppTool(
    server,
    "start_sales_report",
    {
      title: "Start a yearly sales report",
      description:
        "Start building the formal sales report for one calendar year of the signed-in user's company: totals by month, product and customer, saved for an admin to approve before the whole company can see it. " +
        "This is the simple way to start one: prefer generate_sales_report, which covers any months and also a full year, and use this only if that one can't be used. For a quick question about sales, a trend or a chart, use get_sales_summary, which answers straight away. " +
        "It answers at once with a run ID, and the report is built in the background: a success here means it has STARTED, not that it is ready. " +
        "Use get_report_status with that ID to follow it. Call it once per request: every call starts another report.",
      // registerAppTool passes this on to registerTool, but its type does not list it, hence the spread.
      ...{ scopeChallenge: canWrite },
      inputSchema: Input,
      outputSchema: Output,
      // Not read-only: it adds a report. Not destructive: it never changes an earlier one.
      // Not idempotent: calling it twice makes two reports.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.taskStatus.uri } },
    },
    async ({ year }) => {
      const refusal = await refuseOverLimit(tenant);
      if (refusal) return refusal;
      const thisYear = new Date().getUTCFullYear();
      if (year > thisYear) return toolError(`${year} hasn't started yet, so there is nothing to report. Use ${thisYear} or an earlier year.`);

      try {
        const runId = await startReport(tenant, { year });
        return toolResult(
          `The ${year} sales report has started${year === thisYear ? " (this year's orders so far)" : ""}. Run ID: ${runId}. It isn't ready yet. If the user sees a progress card, it updates itself. Otherwise, check with get_report_status in about 10 seconds.`,
          { runId, year, status: "running" as const },
        );
      } catch (error) {
        if (error instanceof NotStarted) {
          console.error(`workflow error: ${safeError(error)}`);
          return toolError("The report could not be started, so nothing was built. This is usually temporary: wait a moment and start it again.");
        }
        return databaseUnavailable(error, "the report was not started");
      }
    },
  );
}
