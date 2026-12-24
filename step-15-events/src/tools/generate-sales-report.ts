import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { countOrders, isBig, sizeOf } from "../reports/confirm";
import { countMonths, monthsToPeriod, reportName } from "../reports/period";
import { NotStarted, startReport } from "../reports/start";
import { newTask, supportsForms, supportsTasks } from "../tasks";
import type { TenantContext } from "../tenant";
import { databaseUnavailable, toolError, toolResult } from "./result";
import { refuseOverLimit } from "./write-limit";
import { WIDGETS } from "../widgets";

// Step 14, prompt 3: the step 13 report as an MCP task. It starts the same Workflow as
// start_sales_report. A client with the Tasks extension gets a task handle and follows it with
// tasks/get; any other client gets the run ID in words, and follows it with get_report_status.
//
// Prompt 4: a report over more than a year asks first. With Tasks and forms the task itself asks the
// person. Without them, the first call starts nothing and says how big the report is, and a second call
// with confirmed: true starts it.

const MAX_MONTHS = 60;

const Month = z.string().regex(/^2\d{3}-(0[1-9]|1[0-2])$/, { error: "Give a month as YYYY-MM, for example 2025-03." });

const Input = z.object({
  from: Month.describe("The first month to include, as YYYY-MM, for example 2025-01."),
  to: Month.describe("The last month to include, as YYYY-MM, for example 2025-12. For the current month, the report covers the orders so far."),
  confirmed: z.boolean().optional().describe("Leave this out. Only when this tool has told you how big the report is, and the user has then said yes to it, call it again with true."),
});

export function registerGenerateSalesReport(server: McpServer, tenant: TenantContext): void {
  registerAppTool(
    server,
    "generate_sales_report",
    {
      title: "Generate a sales report",
      description:
        `Generate the formal sales report for the signed-in user's company for up to ${MAX_MONTHS} months: totals by month, product and customer, saved for an admin to approve before the whole company can see it. ` +
        "Choose this when the user asks for a report over some months, a quarter, or a year or more, or has asked for one when the monthly target is reached (the sales.threshold_reached event). An event alone is not a request: without the user's word, offer the report first. For a quick question about sales, a trend or a chart, use get_sales_summary, which answers straight away. " +
        "The report is built in the background, so you may get a task or a run ID to follow instead of the report. " +
        "Call it once per request: every call starts another report.",
      inputSchema: Input,
      // No outputSchema: the SDK would then insist on a finished result, and a task handle isn't one.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.taskStatus.uri } },
    },
    async ({ from, to, confirmed }, ctx) => {
      const refusal = await refuseOverLimit(tenant);
      if (refusal) return refusal;
      const thisMonth = new Date().toISOString().slice(0, 7);
      if (from > to) return toolError(`The first month (${from}) is after the last month (${to}). Swap them.`);
      if (to > thisMonth) return toolError(`${to} hasn't started yet. Use ${thisMonth} or an earlier month as the last month.`);
      const period = monthsToPeriod(from, to);
      const months = countMonths(period);
      if (months > MAX_MONTHS) return toolError(`That is ${months} months, and a report covers at most ${MAX_MONTHS}. Ask the user for a shorter period.`);

      // With a form the person answers for themselves, so there `confirmed` counts for nothing: a model
      // can't skip the question by setting it.
      const askFirst = isBig(period) && supportsTasks(ctx) && supportsForms(ctx);
      if (isBig(period) && !askFirst && !confirmed) {
        try {
          const orders = await countOrders(tenant, period);
          return toolResult(
            `${sizeOf(period, orders)}. That is more than a year, so nothing has been started. Tell the user the size and ask if they want it. If they say yes, call generate_sales_report again with the same months and confirmed: true.`,
            { ...period, months, orders, status: "needs_confirmation" },
          );
        } catch (error) {
          return databaseUnavailable(error, "the report was not started");
        }
      }

      let runId: string;
      try {
        runId = await startReport(tenant, { period, askFirst });
      } catch (error) {
        if (error instanceof NotStarted) {
          console.error(`workflow error: ${error.message}`);
          return toolError("The report could not be started, so nothing was built. This is usually temporary: wait a moment and start it again.");
        }
        return databaseUnavailable(error, "the report was not started");
      }

      // The report's row and its run both exist by now, so a tasks/get sent this instant finds the task.
      // The SDK's types know only finished tool results; the task handle is the extension's own shape.
      if (supportsTasks(ctx)) return newTask(runId) as unknown as CallToolResult;
      return toolResult(
        `${reportName(period)} has started. Run ID: ${runId}. It isn't ready yet. If the user sees a progress card, it updates itself. Otherwise, check with get_report_status in about 10 seconds.`,
        { runId, ...period, status: "running" },
      );
    },
  );
}
