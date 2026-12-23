import { CLIENT_CAPABILITIES_META_KEY, type ClientCapabilities, type McpServer, MissingRequiredClientCapabilityError, ProtocolError, ProtocolErrorCode, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { sendConfirmation, sizeOf } from "../reports/confirm";
import { cancelReport, runHasDied } from "../reports/run";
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
  | { status: "input_required"; inputRequests: Record<string, object> }
  | { status: "completed"; result: ReturnType<typeof reportResult> }
  | { status: "failed"; error: { code: number; message: string } };

// ttlMs null: no time limit. The report's row stays, so the task can always be read again.
const LIMITS = { ttlMs: null, pollIntervalMs: POLL_INTERVAL_MS };

// Clients say what they support on every request, never once for a whole session. A client that
// didn't say it on THIS request must not be given a task.
function capabilitiesOf(ctx: ServerContext): ClientCapabilities | undefined {
  // The SDK checked the envelope's contents already, but its type for it is empty.
  const envelope = ctx.mcpReq.envelope as { [CLIENT_CAPABILITIES_META_KEY]?: ClientCapabilities } | undefined;
  return envelope?.[CLIENT_CAPABILITIES_META_KEY];
}

export const supportsTasks = (ctx: ServerContext) => capabilitiesOf(ctx)?.extensions?.[TASKS_EXTENSION] !== undefined;

// Whether the client can show the user a form. An empty "elicitation" means forms, and so does one that
// names them; one that names only "url" doesn't.
export function supportsForms(ctx: ServerContext): boolean {
  const elicitation = capabilitiesOf(ctx)?.elicitation;
  return elicitation !== undefined && (elicitation.form !== undefined || elicitation.url === undefined);
}

// The one question a task can ask: is it all right to build such a big report? The key is how the
// answer in tasks/update finds its question, and it is used once in a task's life.
const CONFIRM_KEY = "confirm-size";

const confirmForm = (status: ReportStatus) => ({
  method: "elicitation/create",
  params: {
    mode: "form",
    message: `${sizeOf(status.period, status.ordersFound)}. That is more than a year, so it may take a few minutes. Do you want to build it?`,
    requestedSchema: {
      type: "object",
      properties: { confirm: { type: "boolean", title: "Yes, build this report", description: "Leave it off to cancel the report." } },
      required: ["confirm"],
    },
  },
});

// The answer to the tool call that started the report: the handle, not the report. Every report starts
// like this, so nothing needs to be read back first.
export function newTask(reportId: string) {
  const now = new Date().toISOString();
  return { resultType: "task", taskId: reportId, status: "working", statusMessage: "Starting", createdAt: now, lastUpdatedAt: now, ...LIMITS };
}

// Once a task has ended it must never change again. The task's job is to BUILD the report, so it ends
// when the report is saved. What happens to that report later (approved, refused, expired) is not the
// task's business, which is why a saved report is looked at first.
function stateOf(status: ReportStatus, died: boolean, canAnswer: boolean): TaskState & { statusMessage: string } {
  if (status.report) return { status: "completed", statusMessage: "The report is built.", result: reportResult(status) };
  if (status.status === "refused" || status.status === "cancelled") return { status: "cancelled", statusMessage: status.statusReason ?? "The report was stopped." };
  if (status.status === "failed" || status.stalled || died) {
    const message = status.statusReason ?? "The report stopped by itself and will not finish. Start a new one.";
    return { status: "failed", statusMessage: message, error: { code: ProtocolErrorCode.InternalError, message } };
  }
  // The question goes only to the person who can answer it, and only to an app that can show it. An
  // admin who looks at a colleague's task sees that it waits.
  if (status.status === "waiting" && canAnswer) return { status: "input_required", statusMessage: status.currentStep, inputRequests: { [CONFIRM_KEY]: confirmForm(status) } };
  return { status: "working", statusMessage: status.currentStep };
}

function toTask(status: ReportStatus, died: boolean, canAnswer: boolean) {
  return { taskId: status.runId, ...stateOf(status, died, canAnswer), createdAt: status.startedAt, lastUpdatedAt: status.updatedAt, ...LIMITS };
}

// One answer for a task that doesn't exist, one of another company, and one of a colleague. Anything
// more exact would tell a stranger that the ID is real.
const notFound = () => new ProtocolError(ProtocolErrorCode.InvalidParams, "Task not found. Check the task ID.");

const TaskParams = z.object({ taskId: z.string().max(200) });

// The form's answer. "decline" is a no, and "cancel" is a form that was closed without an answer.
const FormAnswer = z.discriminatedUnion("action", [
  z.object({ action: z.literal("accept"), content: z.object({ confirm: z.boolean() }) }),
  z.object({ action: z.enum(["decline", "cancel"]) }),
]);

const DONE = { resultType: "complete" };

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
    // Only a report that isn't built yet needs a second look: a run that died can't say so itself.
    const died = (status.status === "running" || status.status === "waiting") && (await runHasDied(taskId));
    // If the run ended between the two looks, the row has the real ending by now, so read it again.
    return { ...DONE, ...toTask(died ? await findTask(tenant, taskId) : status, died, status.mine && supportsForms(ctx)) };
  });

  // The two methods below change something, but don't count towards the write limit: they only finish
  // or stop work whose start was counted, and a person must always be able to stop it.

  server.server.setRequestHandler("tasks/update", { params: TaskParams }, async ({ taskId }, ctx) => {
    requireTasks(ctx);
    const status = await findTask(tenant, taskId);
    // The SDK takes the answers out of the params and puts them here, unchecked. It drops an answer that
    // doesn't look like one at all, and keeps only its key.
    const { inputResponses, droppedInputResponseKeys } = ctx.mcpReq;
    const response = inputResponses?.[CONFIRM_KEY];
    const answered = response !== undefined || droppedInputResponseKeys?.includes(CONFIRM_KEY);
    // An answer to a question that isn't open (any more) is ignored, as the extension says.
    if (status.status !== "waiting" || !answered) return DONE;
    // An admin may watch and cancel a colleague's task, but not say yes for them.
    if (!status.mine) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Only the person who started this report can answer its question. Nothing was changed.");
    const answer = FormAnswer.safeParse(response);
    if (!answer.success) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `The answer "${CONFIRM_KEY}" doesn't fit the form. Nothing was changed, and the question is still open.`);
    // Only a clear yes builds the report. Anything else stops it, and it can always be started again.
    const confirmed = answer.data.action === "accept" && answer.data.content.confirm;
    try {
      await sendConfirmation(tenant, taskId, confirmed);
    } catch (error) {
      console.error(`workflow event error: ${error instanceof Error ? error.message : "unknown error"}`);
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The answer could not be delivered, so the report still waits. Send the answer again in a moment.");
    }
    return DONE;
  });

  server.server.setRequestHandler("tasks/cancel", { params: TaskParams }, async ({ taskId }, ctx) => {
    requireTasks(ctx);
    await findTask(tenant, taskId);
    try {
      await cancelReport(tenant, taskId);
    } catch (error) {
      console.error(`task database error: ${error instanceof Error ? error.name : "unknown error"}`);
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The task could not be cancelled just now. Check it, and cancel it again in a moment.");
    }
    return DONE;
  });
}
