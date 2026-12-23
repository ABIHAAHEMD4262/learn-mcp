import { env } from "cloudflare:workers";

// What Cloudflare says about a report's Workflow run (step 14). The report's row in Neon is what tasks
// and tools read, but a run that died could not write that down. Asking the run itself catches it.
//
// A run's ID says nothing about whose it is. Call this only for a report the caller may already see.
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
