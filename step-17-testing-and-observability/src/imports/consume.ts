import { type Query, forTenant } from "../db/database";
import { recordEvents } from "../events/record";
import { audit, ids, logProblem } from "../guard/log";
import { span } from "../guard/trace";
import { type ServiceContext, type TenantContext, asService, companyOf, recheckTenant } from "../tenant";
import { ImportMessage } from "./message";
import { recordResults, saveRows } from "./save-rows";

// The queue's consumer (step 12, prompt 5). Cloudflare calls the Worker's queue() handler with a
// batch of messages, long after the tool call that sent them has been answered.
//
// Which problems are worth another try?
// - Retry: the database or D1 can't be reached, or someone else took the same order number. These
//   pass on their own. The message comes back 30 seconds later, up to 3 times (cloudflare.config.ts).
// - Don't retry: a bad row, an import that has ended, a person who may no longer import, a message
//   that makes no sense. Trying again gives the same answer, so the result is recorded (or the message
//   dropped) and the message is acknowledged.

const DEAD_LETTERS = /-dlq$/;

// Tries inside one delivery when the only problem is an order number someone else just took.
const ATTEMPTS = 3;

type ImportRecord = { status: string; created_by: string };

// FOR UPDATE locks this import until the transaction ends, so two messages of one import take turns.
// Without it, the last two could each miss the other's rows and neither would mark it finished.
const LOCK_IMPORT_SQL = `
  SELECT status, created_by FROM imports WHERE org_id = $1 AND import_id = $2 FOR UPDATE`;

const REFUSE_SQL = `
  UPDATE imports SET status = 'refused', status_reason = $3, ended_at = now()
  WHERE org_id = $1 AND import_id = $2`;

const FINISH_SQL = `
  UPDATE imports SET status = 'finished', ended_at = now()
  WHERE org_id = $1 AND import_id = $2
    AND total_rows = (SELECT count(*) FROM import_rows WHERE org_id = $1 AND import_id = $2)`;

const GAVE_UP = "This row could not be saved after several tries, because of a problem on the server. It is safe to import this row again.";

export async function consumeImports(batch: MessageBatch): Promise<void> {
  const work = DEAD_LETTERS.test(batch.queue) ? giveUp : save;
  // One message at a time, each with its own answer: a message that fails is retried alone, and the
  // ones that worked are never repeated because of it.
  for (const message of batch.messages) {
    const parsed = ImportMessage.safeParse(message.body);
    if (!parsed.success) {
      // Only this Worker sends to the queue, so this is a bug, and no retry will fix it.
      logProblem("import message dropped", new Error("It does not have the expected shape."));
      message.ack();
      continue;
    }
    const { tenant, importId } = parsed.data;
    const about = { orgId: tenant.orgId, requestId: tenant.requestId, importId, attempt: message.attempts };
    const began = Date.now();
    try {
      await span("queue message: import rows", { ...about, rows: parsed.data.rows.length }, () => work(parsed.data));
      audit(tenant, "queue/import-rows", "ok", { durationMs: Date.now() - began, attempt: message.attempts });
      message.ack();
    } catch (error) {
      logProblem("import rows", error, about);
      message.retry();
    }
  }
}

// Runs work on a message's import, in one transaction for the envelope's company, if that import is
// really there and still running. The import ID alone proves nothing: row-level security shows only
// this company's imports, and the person must be the one who started it.
async function withRunningImport(message: ImportMessage, as: Pick<TenantContext, "orgId" | "tier"> | ServiceContext, work: (query: Query) => Promise<void>): Promise<void> {
  const { tenant: envelope, importId } = message;
  await forTenant(
    as,
    async (query) => {
      const [record] = await query<ImportRecord>(LOCK_IMPORT_SQL, [envelope.orgId, importId]);
      if (!record || record.created_by !== envelope.userId) {
        logProblem("import ignored", new Error("This company and person have no such import."), { ...ids(envelope), importId });
        return;
      }
      if (record.status !== "running") return; // refused, failed, or a repeat of the last message
      await work(query);
    },
    "write",
  );
}

async function save(message: ImportMessage): Promise<void> {
  const { orgId } = message.tenant;
  for (let attempt = 1; ; attempt++) {
    try {
      return await withRunningImport(message, await companyOf(message.tenant), async (query) => {
        // Read the person's membership and role NOW, just before writing. They may have been removed
        // or demoted since the import started, and nothing in the message can say so.
        const person = await recheckTenant(message.tenant);
        if (person?.role !== "admin") {
          const reason = `The person who started this import is no longer ${person ? "an admin" : "a member"} of the company, so the remaining rows were not saved.`;
          await query(REFUSE_SQL, [orgId, message.importId, reason]);
          audit(message.tenant, "import/save-rows", "forbidden");
          return;
        }
        const orderNumbers = await saveRows(query, orgId, message.importId, message.rows);
        // These orders can take a month to its sales target. They send no order.created events (step 15).
        await recordEvents(query, message.tenant, { orderNumbers });
        await query(FINISH_SQL, [orgId, message.importId]);
      });
    } catch (error) {
      const { code, constraint } = (error ?? {}) as { code?: string; constraint?: string };
      if (code === "23505" && constraint === "orders_org_id_order_number_key" && attempt < ATTEMPTS) continue;
      throw error;
    }
  }
}

// The dead-letter queue: messages that ran out of retries. Their unfinished rows are marked failed, so
// the import still finishes and the user learns which rows to import again. This saves no orders, so
// it is the server's own bookkeeping. It runs as service:imports, not with the person's rights.
async function giveUp(message: ImportMessage): Promise<void> {
  await withRunningImport(message, await asService("service:imports", message.tenant), async (query) => {
    await recordResults(query, message.tenant.orgId, message.importId, message.rows.map((r) => ({ row: r.row, reason: GAVE_UP })));
    await query(FINISH_SQL, [message.tenant.orgId, message.importId]);
  });
  audit({ ...message.tenant, userId: "service:imports" }, "import/give-up", "ok");
}
