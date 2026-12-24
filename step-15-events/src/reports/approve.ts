import { env } from "cloudflare:workers";
import { z } from "zod";
import { type TenantContext, tenantEnvelope } from "../tenant";

// The approval event (step 13, prompt 5): what approve_report sends, and what the Workflow's
// waitForEvent step waits for. The type must be the same on both sides.
export const APPROVAL_EVENT = "report-approval";

// Who approved it, in the tenant envelope. It holds no role on purpose: the Workflow reads the
// approver's role fresh, right before it publishes.
export const Approval = z.object({
  approver: z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string().min(1) }),
});
export type Approval = z.infer<typeof Approval>;

// Sends the approval to one run, which wakes up and publishes. Call it only after checking that the
// caller is an admin and that the run belongs to their company: the run ID alone proves neither.
export async function sendApproval(tenant: TenantContext, runId: string): Promise<void> {
  const payload: Approval = { approver: tenantEnvelope(tenant) };
  const run = await env.SALES_REPORTS.get(runId);
  await run.sendEvent({ type: APPROVAL_EVENT, payload });
}
