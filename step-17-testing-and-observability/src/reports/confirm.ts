import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant } from "../db/database";
import { type TenantContext, tenantEnvelope } from "../tenant";
import { type Period, countMonths, reportName } from "./period";
import { SIZE_SQL } from "./totals";

// Step 14, prompt 4: a report over more than a year of orders is asked about before it is built.

const MONTHS_WITHOUT_ASKING = 12;

export const isBig = (period: Period) => countMonths(period) > MONTHS_WITHOUT_ASKING;

// The size in words, the same in the form and in the plain question for clients without forms.
export const sizeOf = (period: Period, orders: number | null) =>
  `${reportName(period)} covers ${countMonths(period)} months${orders === null ? "" : ` and ${orders.toLocaleString("en-US")} orders`}`;

// For the plain question, which is asked before anything is started or saved.
export async function countOrders(tenant: TenantContext, period: Period): Promise<number> {
  const [size] = await forTenant(tenant, (query) => query<{ orders: number }>(SIZE_SQL, [tenant.orgId, period.from, period.to]));
  return size?.orders ?? 0;
}

// The event that carries the answer to the waiting Workflow run. The type is the same on both sides.
export const CONFIRMATION_EVENT = "report-confirmation";

// The answer, and who gave it. As with approvals it holds no role and no promise that the person is
// still a member: the Workflow looks that up again when the answer arrives.
export const Confirmation = z.object({
  confirmed: z.boolean(),
  answeredBy: z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string().min(1) }),
});
export type Confirmation = z.infer<typeof Confirmation>;

// Sends the answer to one run, which wakes up and continues or stops. Call it only after checking that
// the caller started this report: the run ID alone doesn't prove that.
export async function sendConfirmation(tenant: TenantContext, runId: string, confirmed: boolean): Promise<void> {
  const payload: Confirmation = { confirmed, answeredBy: tenantEnvelope(tenant) };
  const run = await env.SALES_REPORTS.get(runId);
  await run.sendEvent({ type: CONFIRMATION_EVENT, payload });
}
