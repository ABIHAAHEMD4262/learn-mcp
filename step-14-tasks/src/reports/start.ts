import { env } from "cloudflare:workers";
import { forTenant } from "../db/database";
import { type TenantContext, tenantEnvelope } from "../tenant";
import type { Period } from "./period";
import type { ReportParams } from "./workflow";

// Starts a report: records it in Neon, then starts its Workflow run. This is the only file that starts
// runs (test/architecture.test.ts checks), so every run carries the envelope from a verified token.

const INSERT_REPORT_SQL = `
  INSERT INTO reports (org_id, report_id, created_by, report_year, period_from, period_to) VALUES ($1, $2, $3, $4, $5::date, $6::date)`;

const NOT_STARTED_SQL = `
  UPDATE reports SET status = 'failed', status_reason = $3, ended_at = now(), updated_at = now()
  WHERE org_id = $1 AND report_id = $2 AND status = 'running'`;

// The Workflow run could not be started. Nothing was built, so starting again is safe.
export class NotStarted extends Error {}

// What to report on: a whole calendar year (start_sales_report), or some months (generate_sales_report).
// askFirst: wait for the person's yes before building (./confirm.ts).
export type ReportScope = { year: number } | { period: Period; askFirst?: boolean };

// Returns the run's ID, which is also the report's ID and, for a client with Tasks, the task's ID. It
// doesn't wait for the run.
export async function startReport(tenant: TenantContext, scope: ReportScope): Promise<string> {
  const runId = crypto.randomUUID();
  const period = "period" in scope ? scope.period : undefined;
  // The year of a period is the one it begins in.
  const year = "year" in scope ? scope.year : Number(scope.period.from.slice(0, 4));
  const askFirst = "period" in scope && scope.askFirst === true;
  const params: ReportParams = { tenant: tenantEnvelope(tenant), year, ...(period && { period }), ...(askFirst && { askFirst }) };
  // The record goes first. The other way round, the run could begin before its report exists.
  await forTenant(tenant, (query) => query(INSERT_REPORT_SQL, [tenant.orgId, runId, tenant.userId, year, period?.from ?? null, period?.to ?? null]), "write");
  try {
    await env.SALES_REPORTS.create({ id: runId, params });
  } catch (error) {
    // Mark it failed, so nobody waits for it. The Workflow saves only a report that is still running,
    // so if the run did start after all, it changes nothing.
    await forTenant(tenant, (query) => query(NOT_STARTED_SQL, [tenant.orgId, runId, "The report could not be started, so nothing was built. Start a new one."]), "write");
    throw new NotStarted(error instanceof Error ? error.message : "unknown Workflows error");
  }
  return runId;
}
