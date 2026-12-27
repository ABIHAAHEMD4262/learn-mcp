import { DEFAULT_SETTINGS } from "../company/settings";
import { forTenant } from "../db/database";
import type { TenantContext } from "../tenant";
import type { Period } from "./period";
import type { SalesReport } from "./totals";

// How a report is going (step 13, prompt 4). It is read from Neon, where the Workflow writes down each
// step, and not from the Workflow run itself: Cloudflare deletes a finished run's record after three
// days on the free plan, and a run's ID alone doesn't say which company it belongs to.

export type ReportStatus = {
  runId: string;
  year: number;
  period: Period;
  status: "running" | "waiting" | "ready" | "published" | "refused" | "expired" | "failed" | "cancelled";
  currentStep: string;
  statusReason: string | null;
  startedAt: string;
  updatedAt: string;
  stalled: boolean;
  // Whether the caller started it or is an admin. A colleague may read a published report, but the
  // task behind it (step 14) is not theirs.
  manages: boolean;
  // Whether the caller started it. Only they can answer the question a big report asks.
  mine: boolean;
  ordersFound: number | null;
  // The company's currency now, for the amounts in the report.
  currency: string;
  report: SalesReport | null;
};

// Who may see a report: the person who started it ($2), an admin ($3), and once it is published,
// everyone in the company. $4 is the run ID, or NULL for the caller's own latest report. The company
// ($1), the person and the role all come from the token and the fresh membership check.
// Retries take about two hours at the very most, so a run with no news for a day has died.
const REPORT_SQL = `
  SELECT r.report_id::text AS id, r.report_year AS year, r.status, r.current_step, r.status_reason, r.report, r.created_at, r.updated_at,
         COALESCE(r.period_from, make_date(r.report_year, 1, 1))::text AS period_from,
         COALESCE(r.period_to, make_date(r.report_year, 12, 31))::text AS period_to,
         r.created_by = $2 AS mine, r.created_by = $2 OR $3::boolean AS manages, r.orders_found,
         (SELECT trim(s.currency) FROM company_settings s WHERE s.org_id = $1) AS currency,
         r.status = 'running' AND r.updated_at < now() - interval '1 day' AS stalled
  FROM reports r
  WHERE r.org_id = $1
    AND CASE WHEN $4::uuid IS NULL THEN r.created_by = $2
             ELSE r.report_id = $4::uuid AND (r.created_by = $2 OR $3::boolean OR r.status = 'published') END
  ORDER BY r.created_at DESC
  LIMIT 1`;

type ReportRow = {
  id: string; year: number; status: ReportStatus["status"]; current_step: string; status_reason: string | null;
  report: SalesReport | null; created_at: Date; updated_at: Date; period_from: string; period_to: string;
  mine: boolean; manages: boolean; orders_found: number | null; currency: string | null; stalled: boolean;
};

// null: there is no such report for this caller. One they may not see looks exactly the same as none.
export async function readReportStatus(tenant: TenantContext, runId?: string): Promise<ReportStatus | null> {
  const [row] = await forTenant(tenant, (query) => query<ReportRow>(REPORT_SQL, [tenant.orgId, tenant.userId, tenant.role === "admin", runId ?? null]));
  if (!row) return null;
  return {
    runId: row.id,
    year: row.year,
    period: { from: row.period_from, to: row.period_to },
    status: row.status,
    currentStep: row.current_step,
    statusReason: row.status_reason,
    startedAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    stalled: row.stalled,
    manages: row.manages,
    mine: row.mine,
    ordersFound: row.orders_found,
    currency: row.currency ?? DEFAULT_SETTINGS.currency,
    report: row.report,
  };
}
