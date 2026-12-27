import { env } from "cloudflare:workers";
import { forTenant } from "../db/database";
import { span } from "../guard/trace";
import { type TenantContext, tenantEnvelope } from "../tenant";
import { CsvProblem, type CsvRow } from "./csv";
import { type ImportMessage, ROWS_PER_MESSAGE } from "./message";

// Starts an import: records it in Neon, then puts its rows on the queue, 50 to a message. This is
// the only file that sends to the queue (test/architecture.test.ts checks).

const INSERT_IMPORT_SQL = `
  INSERT INTO imports (org_id, import_id, created_by, total_rows) VALUES ($1, $2, $3, $4)`;

const NOT_QUEUED_SQL = `
  UPDATE imports SET status = 'failed', status_reason = $3, ended_at = now()
  WHERE org_id = $1 AND import_id = $2 AND status = 'running'`;

// One sendBatch call may carry 256 KB in all. The rows go in ONE call, so they are queued together or
// not at all. Written as JSON, a file made mostly of quote marks or backslashes can outgrow that.
const MAX_SEND_BYTES = 250_000;

// The rows didn't reach the queue. Nothing was imported, so starting again is safe.
export class NotQueued extends Error {}

export async function startImport(tenant: TenantContext, rows: CsvRow[]): Promise<{ importId: string; batches: number }> {
  const importId = crypto.randomUUID();
  const messages: { body: ImportMessage }[] = [];
  for (let i = 0; i < rows.length; i += ROWS_PER_MESSAGE) {
    messages.push({ body: { tenant: tenantEnvelope(tenant), importId, rows: rows.slice(i, i + ROWS_PER_MESSAGE) } });
  }
  if (new TextEncoder().encode(JSON.stringify(messages)).length > MAX_SEND_BYTES) {
    throw new CsvProblem("The CSV is too big to queue in one go. Split the file in two and import each part on its own, with the header in each.");
  }

  // The record goes first. The other way round, a message could be processed before its import exists.
  await forTenant(tenant, (query) => query(INSERT_IMPORT_SQL, [tenant.orgId, importId, tenant.userId, rows.length]), "write");
  try {
    // At most 20 messages (1,000 rows); one call may send 100.
    await span("queue send: import rows", { orgId: tenant.orgId, requestId: tenant.requestId, importId, messages: messages.length }, () => env.ORDER_IMPORTS.sendBatch(messages));
  } catch (error) {
    // Mark it failed, so nobody waits for it. The consumer only saves rows of a running import, so
    // if some messages did get through, they are ignored.
    await forTenant(tenant, (query) => query(NOT_QUEUED_SQL, [tenant.orgId, importId, "The rows could not be put on the queue, so nothing was imported."]), "write");
    throw new NotQueued(error instanceof Error ? error.message : "unknown queue error");
  }
  return { importId, batches: messages.length };
}
