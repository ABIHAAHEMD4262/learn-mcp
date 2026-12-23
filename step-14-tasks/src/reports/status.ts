import { forTenant } from "../db/database";
import type { TenantContext } from "../tenant";
import type { SalesReport } from "./totals";

// How a report is going (step 13, prompt 4). It is read from Neon, where the Workflow writes down each
// step, and not from the Workflow run itself: Cloudflare deletes a finished run's record after three
// days on the free plan, and a run's ID alone doesn't say which company it belongs to.

export type ReportStatus = {
  runId: string;
  year: number;
  status: "running" | "ready" | "published" | "refused" | "expired" | "failed";
  currentStep: string;
  statusReason: string | null;
  startedAt: string;
  stalled: boolean;
  report: SalesReport | null;
};

// Who may see a report: the person who started it ($2), an admin ($3), and once it is published,
// everyone in the company. $4 is the run ID, or NULL for the caller's own latest report. The company
// ($1), the person and the role all come from the token and the fresh membership check.
// Retries take about two hours at the very most, so a run still going after a day has died.
const REPORT_SQL = `
  SELECT r.report_id::text AS id, r.report_year AS year, r.status, r.current_step, r.status_reason, r.report, r.created_at,
         r.status = 'running' AND r.created_at < now() - interval '1 day' AS stalled
  FROM reports r
  WHERE r.org_id = $1
    AND CASE WHEN $4::uuid IS NULL THEN r.created_by = $2
             ELSE r.report_id = $4::uuid AND (r.created_by = $2 OR $3::boolean OR r.status = 'published') END
  ORDER BY r.created_at DESC
  LIMIT 1`;

type ReportRow = {
  id: string; year: number; status: ReportStatus["status"]; current_step: string; status_reason: string | null;
  report: SalesReport | null; created_at: Date; stalled: boolean;
};

// null: there is no such report for this caller. One they may not see looks exactly the same as none.
export async function readReportStatus(tenant: TenantContext, runId?: string): Promise<ReportStatus | null> {
  const [row] = await forTenant(tenant, (query) => query<ReportRow>(REPORT_SQL, [tenant.orgId, tenant.userId, tenant.role === "admin", runId ?? null]));
  if (!row) return null;
  return {
    runId: row.id,
    year: row.year,
    status: row.status,
    currentStep: row.current_step,
    statusReason: row.status_reason,
    startedAt: row.created_at.toISOString(),
    stalled: row.stalled,
    report: row.report,
  };
}
