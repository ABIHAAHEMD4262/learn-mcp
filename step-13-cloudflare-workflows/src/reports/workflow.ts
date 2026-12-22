import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { z } from "zod";
import { type Query, forTenant } from "../db/database";
import { type TenantEnvelope, companyOf, recheckTenant } from "../tenant";
import type { ReportStatus } from "./status";
import { LAST_ORDER_SQL, ORDERS_PER_PAGE, PAGE_SQL, type PageTotals, type SalesReport, buildReport } from "./totals";

// generate_sales_report (step 13, prompt 3): builds one company's sales report for one year, in steps.
//
// Cloudflare saves the result of every finished step. If the Worker crashes or is redeployed, run()
// starts again from the top, but a finished step is not run again: step.do hands back its saved result.
// So two rules hold here:
// - Everything that reads or writes data is inside a step. Code between steps may run many times.
// - Step names never change between runs of the same job (no dates, no random parts), because the
//   saved results are found by name.
//
// Any step can still run twice: it may finish its work and crash before Cloudflare saves the result.
// The comment on each step says why that does no harm.

// What a run is started with: the tenant envelope and the year. The report's ID is the run's own ID.
export const ReportParams = z.object({
  tenant: z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string().min(1) }),
  year: z.number().int().min(2000).max(2100),
});
export type ReportParams = z.infer<typeof ReportParams>;

// Four more tries, 10, 20, 40 and 80 seconds apart: long enough for a sleeping database to wake up.
const RETRY: WorkflowStepConfig = { retries: { limit: 4, delay: "10 seconds", backoff: "exponential" }, timeout: "1 minute" };
// Writing down that a run failed matters more, because the user is waiting for an answer: about 2 hours.
const RETRY_LONGER: WorkflowStepConfig = { retries: { limit: 8, delay: "30 seconds", backoff: "exponential" }, timeout: "1 minute" };

const pageLabel = (page: number) => `Reading orders, page ${page}`;

// FOR UPDATE locks the report's row until the transaction ends, so nothing else changes it meanwhile.
const LOCK_REPORT_SQL = `
  SELECT status, created_by FROM reports WHERE org_id = $1 AND report_id = $2 FOR UPDATE`;

const STEP_SQL = `
  UPDATE reports SET current_step = $3 WHERE org_id = $1 AND report_id = $2 AND status = 'running'`;

const SAVE_SQL = `
  UPDATE reports SET status = 'ready', current_step = 'Waiting for an admin to approve it', report = $3::jsonb, saved_at = now()
  WHERE org_id = $1 AND report_id = $2 AND status = 'running'`;

const END_SQL = `
  UPDATE reports SET status = $3, status_reason = $4, ended_at = now()
  WHERE org_id = $1 AND report_id = $2 AND created_by = $5 AND status = 'running'`;

const FAILED =
  "The report could not be built after several tries, because of a problem on the server. Nothing was published. Start a new report; if that one fails too, tell the person who runs this server.";

export class GenerateSalesReport extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<{ status: ReportStatus["status"] }> {
    // Only this Worker starts runs, so params that don't fit are a bug, and trying again won't help.
    const params = ReportParams.safeParse(event.payload);
    if (!params.success) throw new NonRetryableError("The run's params don't have the expected shape.");
    const { tenant, year } = params.data;
    const reportId = event.instanceId;

    try {
      // Safe to repeat: it reads, and writes the same words to the same row. A repeat could see a newer
      // last order, but no page has been read yet, and every page uses the result that was saved.
      const lastOrderId = await step.do("prepare", RETRY, () =>
        onReport(tenant, reportId, async (query) => {
          const [last] = await query<{ id: string }>(LAST_ORDER_SQL, [tenant.orgId, year]);
          await query(STEP_SQL, [tenant.orgId, reportId, pageLabel(1)]);
          return last?.id ?? "0";
        }),
      );

      // Safe to repeat: the same page is always the same orders, and its subtotals are returned, not
      // added to anything stored. A total kept in the database would grow each time a step was repeated.
      const pages: PageTotals[] = [];
      for (let page = 1, after = "0"; ; page++) {
        const totals = await step.do(`read orders page ${page}`, RETRY, () =>
          onReport(tenant, reportId, async (query) => {
            const [found] = await query<PageTotals>(PAGE_SQL, [tenant.orgId, year, after, lastOrderId]);
            if (!found) throw new Error("The page query returned nothing.");
            await query(STEP_SQL, [tenant.orgId, reportId, found.orders < ORDERS_PER_PAGE ? "Adding up the totals" : pageLabel(page + 1)]);
            return found;
          }),
        );
        // `pages` is built only from saved step results, so it is the same after a restart.
        pages.push(totals);
        if (totals.orders < ORDERS_PER_PAGE || totals.lastOrderId === null) break;
        after = totals.lastOrderId;
      }

      // Safe to repeat: it works from the saved subtotals and only reads names.
      const report = await step.do("add up totals", RETRY, () =>
        onReport(tenant, reportId, async (query) => {
          const built = await buildReport(query, tenant.orgId, year, pages);
          await query(STEP_SQL, [tenant.orgId, reportId, "Saving the report"]);
          return built;
        }),
      );

      // Safe to repeat: it fills in the one row this run owns, and only while that row is still running.
      return await step.do("save report", RETRY, () => saveReport(tenant, reportId, report));
    } catch (error) {
      // A step ran out of tries. Tell the user in plain words; the real error goes to the logs and to
      // the run's own record. Safe to repeat: a row that has already ended is left alone.
      await step.do("record failure", RETRY_LONGER, async () => {
        console.error(`org:${tenant.orgId} report ${reportId} failed: ${describeError(error)}`);
        await forTenant(await companyOf(tenant), (query) => query(END_SQL, [tenant.orgId, reportId, "failed", FAILED, tenant.userId]), "write");
      });
      // Thrown again, so Cloudflare lists the run as errored instead of complete.
      throw error;
    }
  }
}

// Runs work on this run's report, in one transaction for the envelope's company, through the tenant
// router. The report must be this company's, and started by the person in the envelope.
async function onReport<T>(envelope: TenantEnvelope, reportId: string, work: (query: Query, status: ReportStatus["status"]) => Promise<T>): Promise<T> {
  return forTenant(
    await companyOf(envelope),
    async (query) => {
      const [record] = await query<{ status: ReportStatus["status"]; created_by: string }>(LOCK_REPORT_SQL, [envelope.orgId, reportId]);
      if (!record || record.created_by !== envelope.userId) throw new NonRetryableError("This company and person have no such report.");
      return work(query, record.status);
    },
    "write",
  );
}

async function saveReport(envelope: TenantEnvelope, reportId: string, report: SalesReport): Promise<{ status: ReportStatus["status"] }> {
  return onReport(envelope, reportId, async (query, status) => {
    // Not running: this step already did its work and only its result was lost, or the report was
    // marked failed because its start looked broken (./start.ts). Either way, leave it as it is.
    if (status !== "running") return { status };
    // The person may have been removed from the company since the run began. Look NOW, just before writing.
    if (!(await recheckTenant(envelope))) {
      await query(END_SQL, [envelope.orgId, reportId, "refused", "The person who started this report is no longer a member of the company, so it was not saved.", envelope.userId]);
      return { status: "refused" };
    }
    await query(SAVE_SQL, [envelope.orgId, reportId, JSON.stringify(report)]);
    return { status: "ready" };
  });
}

function describeError(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : "unknown error";
  return text.replace(/postgres(ql)?:\/\/\S+/gi, "[connection string removed]");
}
