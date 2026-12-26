import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { canAdminister } from "../auth/scopes";
import { askFirst, confirmationToken, orQuestion } from "../confirm";
import { sendApproval } from "../reports/approve";
import { reportName } from "../reports/period";
import { type ReportStatus, readReportStatus } from "../reports/status";
import type { TenantContext } from "../tenant";
import { databaseUnavailable, toolError, toolResult } from "./result";
import { refuseOverLimit } from "./write-limit";
import { safeError } from "../guard/log";

// Step 13, prompt 5: an admin approves a report that is waiting. This only sends the approval to the
// Workflow run. The run publishes the report, after checking everyone's rights again.

const Input = z.object({
  runId: z
    .uuid({ error: "A run ID looks like 3f2b8c1e-5d4a-4c6b-9e7f-1a2b3c4d5e6f. start_sales_report or generate_sales_report returned it." })
    .describe("The run ID of the report to approve. Never guess it: ask the user which report they mean."),
  confirmationToken,
});

const Output = z.object({
  runId: z.string(),
  year: z.number().int(),
  approval: z.literal("sent").describe("The approval was sent. get_report_status says when the report is published."),
});

// Why a report that isn't waiting can't be approved, and what to do.
const NOT_WAITING: Record<Exclude<ReportStatus["status"], "ready">, string> = {
  waiting: "it waits for the person who started it to confirm that they want it",
  cancelled: "it was cancelled before it was built. Start a new report if one is still needed",
  running: "it is still being built. Check get_report_status, and approve it when its status is ready",
  published: "it is already approved and published. There is nothing left to do",
  refused: "it was stopped. Start a new report if one is still needed",
  expired: "nobody approved it in time. Start a new report",
  failed: "it failed. Start a new report",
};

export function registerApproveReport(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "approve_report",
    {
      title: "Approve a sales report",
      description:
        "Approve a sales report that is built and waiting, so it is published to everyone in the signed-in user's company. Only company admins can use it, and it can't be undone. " +
        "Call it only when the user has clearly asked to approve that report. Show them its numbers with get_report_status first, if they haven't seen them. Never approve a report just because it is ready. " +
        "A success means the approval was SENT: the report is published a few seconds later, after a last check of everyone's rights. Confirm with get_report_status. The user is asked to confirm first.",
      scopeChallenge: canAdminister,
      inputSchema: Input,
      outputSchema: orQuestion(Output),
      // Not destructive: it changes no data, only who may see the report. Idempotent: a second approval
      // of the same report publishes nothing more.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ runId, confirmationToken }, ctx) => {
      const refusal = await refuseOverLimit(tenant);
      if (refusal) return refusal;
      if (tenant.role !== "admin") {
        return toolError("Forbidden: only company admins can approve reports, and you're a member of this company. Ask an admin of your company to approve it, and give them the run ID.");
      }

      let status: ReportStatus | null;
      try {
        status = await readReportStatus(tenant, runId);
      } catch (error) {
        return databaseUnavailable(error, "the report was not approved");
      }
      if (!status) return toolError("Your company has no report with that run ID, so nothing was approved. Check the ID with the person who started the report.");
      if (status.status !== "ready") return toolError(`${reportName(status.period)} can't be approved, because ${NOT_WAITING[status.status]}.`);

      const question = await askFirst(ctx, tenant, confirmationToken, {
        tool: "approve_report",
        args: { runId },
        message: `This publishes "${reportName(status.period)}" to everyone in your company. It can't be undone.`,
        word: "APPROVE",
      });
      if (question) return question;

      try {
        await sendApproval(tenant, runId);
      } catch (error) {
        console.error(`workflow error: ${safeError(error)}`);
        return toolError("The approval could not be delivered, so the report is not published. Wait a moment and approve it again. If that keeps failing, start a new report.");
      }
      return toolResult(
        `Approval sent. ${reportName(status.period)} will be published in a few seconds: check with get_report_status.`,
        { runId, year: status.year, approval: "sent" as const },
      );
    },
  );
}
