import { CLIENT_CAPABILITIES_META_KEY, type ClientCapabilities, type McpServer, MissingRequiredClientCapabilityError, ProtocolError, ProtocolErrorCode, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { runHasDied } from "../reports/run";
import { type ReportStatus, readReportStatus } from "../reports/status";
import type { TenantContext } from "../tenant";
import { reportResult } from "../tools/get-report-status";

// Step 14: the MCP Tasks extension, for sales reports. https://modelcontextprotocol.io/extensions/tasks/overview
// The SDK we use has no server side for this extension, so its methods are written here.
//
// A task is not stored anywhere of its own. Its ID is the report's ID, and its state is worked out on
// every request from the report's row and its Workflow run. So any copy of the Worker can answer.

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";

// How often a client should ask. A report takes from seconds to a few minutes.
const POLL_INTERVAL_MS = 5000;

type TaskState =
  | { status: "working" | "cancelled" }
  | { status: "completed"; result: ReturnType<typeof reportResult> }
  | { status: "failed"; error: { code: number; message: string } };

// ttlMs null: no time limit. The report's row stays, so the task can always be read again.
const LIMITS = { ttlMs: null, pollIntervalMs: POLL_INTERVAL_MS };

// Clients say what they support on every request, never once for a whole session. A client that
// didn't say it on THIS request must not be given a task.
export function supportsTasks(ctx: ServerContext): boolean {
  // The SDK checked the envelope's contents already, but its type for it is empty.
  const envelope = ctx.mcpReq.envelope as { [CLIENT_CAPABILITIES_META_KEY]?: ClientCapabilities } | undefined;
  return envelope?.[CLIENT_CAPABILITIES_META_KEY]?.extensions?.[TASKS_EXTENSION] !== undefined;
}

// The answer to the tool call that started the report: the handle, not the report. Every report starts
// like this, so nothing needs to be read back first.
export function newTask(reportId: string) {
  const now = new Date().toISOString();
  return { resultType: "task", taskId: reportId, status: "working", statusMessage: "Starting", createdAt: now, lastUpdatedAt: now, ...LIMITS };
}

// Once a task has ended it must never change again. The task's job is to BUILD the report, so it ends
// when the report is saved. What happens to that report later (approved, refused, expired) is not the
// task's business, which is why a saved report is looked at first.
function stateOf(status: ReportStatus, died: boolean): TaskState & { statusMessage: string } {
  if (status.report) return { status: "completed", statusMessage: "The report is built.", result: reportResult(status) };
  if (status.status === "refused" || status.status === "cancelled") return { status: "cancelled", statusMessage: status.statusReason ?? "The report was stopped." };
  if (status.status === "failed" || status.stalled || died) {
    const message = status.statusReason ?? "The report stopped by itself and will not finish. Start a new one.";
    return { status: "failed", statusMessage: message, error: { code: ProtocolErrorCode.InternalError, message } };
  }
  return { status: "working", statusMessage: status.currentStep };
}

function toTask(status: ReportStatus, died: boolean) {
  return { taskId: status.runId, ...stateOf(status, died), createdAt: status.startedAt, lastUpdatedAt: status.updatedAt, ...LIMITS };
}

// One answer for a task that doesn't exist, one of another company, and one of a colleague. Anything
// more exact would tell a stranger that the ID is real.
const notFound = () => new ProtocolError(ProtocolErrorCode.InvalidParams, "Task not found. Check the task ID.");

const TaskParams = z.object({ taskId: z.string().max(200) });

// The report behind a task, if this caller may manage it: they started it, or they are an admin of the
// company. Every task method goes through here first.
async function findTask(tenant: TenantContext, taskId: string): Promise<ReportStatus> {
  if (!z.uuid().safeParse(taskId).success) throw notFound();
  let status: ReportStatus | null;
  try {
    status = await readReportStatus(tenant, taskId);
  } catch (error) {
    // Only the kind of problem goes to the logs, and the caller gets no internal details.
    console.error(`task database error: ${error instanceof Error ? error.name : "unknown error"}`);
    throw new ProtocolError(ProtocolErrorCode.InternalError, "The task could not be read. It carries on in the background: wait a moment and check again.");
  }
  if (!status?.manages) throw notFound();
  return status;
}

function requireTasks(ctx: ServerContext): void {
  if (!supportsTasks(ctx)) throw new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } });
}

export function registerReportTasks(server: McpServer, tenant: TenantContext): void {
  server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });

  server.server.setRequestHandler("tasks/get", { params: TaskParams }, async ({ taskId }, ctx) => {
    requireTasks(ctx);
    const status = await findTask(tenant, taskId);
    // Only a report that is still being built needs a second look: a run that died can't say so itself.
    const died = status.status === "running" && (await runHasDied(taskId));
    // If the run ended between the two looks, the row has the real ending by now, so read it again.
    return { resultType: "complete", ...toTask(died ? await findTask(tenant, taskId) : status, died) };
  });
}
