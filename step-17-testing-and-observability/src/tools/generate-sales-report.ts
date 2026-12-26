import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { canWrite } from "../auth/scopes";
import { askFirst, confirmationToken } from "../confirm";
import { countOrders, isBig, sizeOf } from "../reports/confirm";
import { countMonths, monthsToPeriod, reportName } from "../reports/period";
import { NotStarted, startReport } from "../reports/start";
import { newTask } from "../tasks";
import { supportsForms, supportsTasks } from "../tasks/capabilities";
import type { TenantContext } from "../tenant";
import { databaseUnavailable, toolError, toolResult } from "./result";
import { refuseOverLimit } from "./write-limit";
import { WIDGETS } from "../widgets";
import { safeError } from "../guard/log";

// Step 14, prompt 3: the step 13 report as an MCP task. It starts the same Workflow as
// start_sales_report. A client with the Tasks extension gets a task handle and follows it with
// tasks/get; any other client gets the run ID in words, and follows it with get_report_status.
//
// Prompt 4: a report over more than a year asks first. With Tasks and forms the task itself asks the
// person. Without them, the tool asks before it starts anything (step 16: src/confirm/), and a second call
// with the sealed answer starts it.

const MAX_MONTHS = 60;

const Month = z.string().regex(/^2\d{3}-(0[1-9]|1[0-2])$/, { error: "Give a month as YYYY-MM, for example 2025-03." });

const Input = z.object({
  from: Month.describe("The first month to include, as YYYY-MM, for example 2025-01."),
  to: Month.describe("The last month to include, as YYYY-MM, for example 2025-12. For the current month, the report covers the orders so far."),
  confirmationToken,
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
      // registerAppTool passes this on to registerTool, but its type does not list it, hence the spread.
      ...{ scopeChallenge: canWrite },
      inputSchema: Input,
      // No outputSchema: the SDK would then insist on a finished result, and a task handle isn't one.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.taskStatus.uri } },
    },
    async ({ from, to, confirmationToken }, ctx) => {
      const refusal = await refuseOverLimit(tenant);
      if (refusal) return refusal;
      const thisMonth = new Date().toISOString().slice(0, 7);
      if (from > to) return toolError(`The first month (${from}) is after the last month (${to}). Swap them.`);
      if (to > thisMonth) return toolError(`${to} hasn't started yet. Use ${thisMonth} or an earlier month as the last month.`);
      const period = monthsToPeriod(from, to);
      const months = countMonths(period);
      if (months > MAX_MONTHS) return toolError(`That is ${months} months, and a report covers at most ${MAX_MONTHS}. Ask the user for a shorter period.`);

      // With Tasks and forms, the task itself asks the person, after it has started.
      const taskAsks = isBig(period) && supportsTasks(ctx) && supportsForms(ctx);
      if (isBig(period) && !taskAsks) {
        let orders: number;
        try {
          orders = await countOrders(tenant, period);
        } catch (error) {
          return databaseUnavailable(error, "the report was not started");
        }
        const question = await askFirst(ctx, tenant, confirmationToken, {
          tool: "generate_sales_report",
          args: { from, to },
          message: `${sizeOf(period, orders)}. That is more than a year, so it may take a few minutes to build.`,
          word: "BUILD",
        });
        // The size is added for the report widget, which shows it.
        if (question && "structuredContent" in question && question.structuredContent) {
          return { ...question, structuredContent: { ...question.structuredContent, ...period, months, orders, status: "needs_confirmation" } };
        }
        if (question) return question;
      }

      let runId: string;
      try {
        runId = await startReport(tenant, { period, askFirst: taskAsks });
      } catch (error) {
        if (error instanceof NotStarted) {
          console.error(`workflow error: ${safeError(error)}`);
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
