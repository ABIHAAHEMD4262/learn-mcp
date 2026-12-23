import { env } from "cloudflare:workers";
import { forTenant } from "../db/database";
import type { TenantContext } from "../tenant";

// The Workflow run behind a report (step 14): has it died, and stop it. The report's row in Neon is what
// tasks and tools read, but a run that died could not write that down. Asking the run itself catches it.
//
// A run's ID says nothing about whose it is. Use these only for a report the caller may manage.
export async function runHasDied(reportId: string): Promise<boolean> {
  try {
    const { status } = await (await env.SALES_REPORTS.get(reportId)).status();
    return status === "errored" || status === "terminated";
  } catch (error) {
    // Not knowing isn't dying: the row's own word stands, and the next check asks again.
    console.error(`workflow status error: ${error instanceof Error ? error.message : "unknown error"}`);
    return false;
  }
}

// $3: the caller. $4: whether they are an admin. Only a report that isn't built yet can be cancelled.
const CANCEL_SQL = `
  UPDATE reports SET status = 'cancelled', ended_at = now(), updated_at = now(),
         status_reason = CASE WHEN created_by = $3 THEN 'The person who started it cancelled it.' ELSE 'An admin of the company cancelled it.' END
  WHERE org_id = $1 AND report_id = $2 AND status IN ('running', 'waiting') AND (created_by = $3 OR $4::boolean)`;

const IS_CANCELLED_SQL = `
  SELECT 1 FROM reports WHERE org_id = $1 AND report_id = $2 AND status = 'cancelled'`;

// Cancels a report that is still being built. One that has already ended is left as it is.
export async function cancelReport(tenant: TenantContext, reportId: string): Promise<void> {
  // The row first. Postgres lets either this or the Workflow's "save report" step win, never both. So
  // a report that was saved a moment ago stays saved, and its run is not touched.
  const cancelled = await forTenant(
    tenant,
    async (query) => {
      await query(CANCEL_SQL, [tenant.orgId, reportId, tenant.userId, tenant.role === "admin"]);
      return (await query(IS_CANCELLED_SQL, [tenant.orgId, reportId])).length > 0;
    },
    "write",
  );
  if (!cancelled) return;
  try {
    await (await env.SALES_REPORTS.get(reportId)).terminate();
  } catch (error) {
    // The run had already ended, or Cloudflare could not be reached. Nothing is lost: the run looks at
    // the row in every step, and stops by itself when it finds the report cancelled.
    console.error(`workflow terminate error: ${error instanceof Error ? error.message : "unknown error"}`);
  }
}
