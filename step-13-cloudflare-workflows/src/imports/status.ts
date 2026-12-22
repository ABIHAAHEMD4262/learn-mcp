import { forTenant } from "../db/database";
import type { TenantContext } from "../tenant";

// How an import is going (step 12, prompt 6): read from Neon, where the consumer records every row.

// Many failures often share one cause, so they are grouped by reason. That keeps the answer small
// whether 3 rows failed or 900.
export const MAX_REASONS = 10;
export const ROWS_PER_REASON = 10;

export type ImportStatus = {
  importId: string;
  status: "running" | "finished" | "refused" | "failed";
  statusReason: string | null;
  startedAt: string;
  totalRows: number;
  rowsSaved: number;
  rowsFailed: number;
  stalled: boolean;
  failures: { reason: string; count: number; rows: number[] }[];
  otherReasons: number;
};

// Only the caller's own imports: the company ($1) and the person ($2) both come from the token.
// $3 is the import ID, or NULL for their latest import. The queue keeps a message for one day, and
// the dead-letter queue one more, so an import still running after two days has lost its rows.
const IMPORT_SQL = `
  SELECT i.import_id::text AS id, i.status, i.status_reason, i.total_rows, i.created_at,
         i.status = 'running' AND i.created_at < now() - interval '2 days' AS stalled,
         (SELECT count(*)::int FROM import_rows r WHERE r.org_id = $1 AND r.import_id = i.import_id AND r.outcome = 'saved') AS saved,
         (SELECT count(*)::int FROM import_rows f WHERE f.org_id = $1 AND f.import_id = i.import_id AND f.outcome = 'failed') AS failed
  FROM imports i
  WHERE i.org_id = $1 AND i.created_by = $2 AND ($3::uuid IS NULL OR i.import_id = $3::uuid)
  ORDER BY i.created_at DESC
  LIMIT 1`;

// The most common reasons first, each with its first few rows.
const FAILURES_SQL = `
  SELECT reason, count(*)::int AS count, (array_agg(row_no ORDER BY row_no))[1:${ROWS_PER_REASON}] AS rows,
         (count(*) OVER ())::int AS reasons
  FROM import_rows
  WHERE org_id = $1 AND import_id = $2 AND outcome = 'failed'
  GROUP BY reason
  ORDER BY count(*) DESC, min(row_no)
  LIMIT ${MAX_REASONS}`;

type ImportRow = {
  id: string; status: ImportStatus["status"]; status_reason: string | null; total_rows: number; created_at: Date;
  stalled: boolean; saved: number; failed: number;
};

// null: the caller has no such import. Someone else's import looks exactly the same as none.
export async function readImportStatus(tenant: TenantContext, importId?: string): Promise<ImportStatus | null> {
  return forTenant(tenant, async (query) => {
    const [found] = await query<ImportRow>(IMPORT_SQL, [tenant.orgId, tenant.userId, importId ?? null]);
    if (!found) return null;
    const failures =
      found.failed > 0 ? await query<{ reason: string; count: number; rows: number[]; reasons: number }>(FAILURES_SQL, [tenant.orgId, found.id]) : [];
    return {
      importId: found.id,
      status: found.status,
      statusReason: found.status_reason,
      startedAt: found.created_at.toISOString(),
      totalRows: found.total_rows,
      rowsSaved: found.saved,
      rowsFailed: found.failed,
      stalled: found.stalled,
      failures: failures.map(({ reason, count, rows }) => ({ reason, count, rows })),
      otherReasons: Math.max(0, (failures[0]?.reasons ?? 0) - failures.length),
    };
  });
}
