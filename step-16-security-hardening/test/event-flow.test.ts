import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, expect, it } from "vitest";
import { WITH_TASKS, addMember, asTenant, call, createUser, ensureCompany, rpc, tokenFor } from "./helpers";

// Step 15, prompt 5: the example flow in NOTES.md, played by a pretend app with Events and Tasks.
// An order reaches the monthly target, the event arrives, the chart is shown, and the report is built.
// Every argument after the event comes from the event itself, as the sales-event-follow-up skill says.

const ORG = `zz_flow_${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`;
const asOwner = (statements: [string, unknown[]?][]) => asTenant(env.MIGRATION_DATABASE_URL, ORG, statements);
const MONTH = "2026-11";

beforeAll(async () => {
  if (!env.CONNECTOR_DATABASE_URL || !env.MIGRATION_DATABASE_URL) {
    throw new Error("These tests need CONNECTOR_DATABASE_URL and MIGRATION_DATABASE_URL for step-16-dev in .dev.vars.");
  }
  await ensureCompany(ORG, "Event flow");
  await asOwner([
    [`WITH g AS (INSERT INTO categories (org_id, name) VALUES ($1, 'Pantry') RETURNING category_id),
           cu AS (INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Corner Shop', 'corner@flow.example', 'Karachi'))
      INSERT INTO products (org_id, name, category_id, list_price) SELECT $1, 'Tea', category_id, 10 FROM g`, [ORG]],
    ["INSERT INTO company_playbook (org_id, monthly_sales_target) VALUES ($1, 100)", [ORG]],
  ]);
});
afterAll(async () => {
  if (!env.MIGRATION_DATABASE_URL) return;
  await asOwner(["event_outbox", "reports", "company_playbook", "order_items", "orders", "products", "customers", "categories"].map((t) => [`DELETE FROM ${t} WHERE org_id = $1`, [ORG]]));
});

it("an order reaches the target, the event leads to the chart, and the report task finishes", async () => {
  await using runs = await introspectWorkflow(env.SALES_REPORTS);
  const { userId } = await createUser("Fatima Flow");
  await addMember(userId, ORG, "member");
  const token = await tokenFor({ userId, orgId: ORG });

  // 1. The app starts to listen, from now on.
  const poll = async (cursor: string | null) => (await rpc(token, "events/poll", { name: "sales.threshold_reached", cursor })).result as unknown as { events: { data: { month: string; total: number; threshold: number } }[]; cursor: string };
  const { cursor } = await poll(null);

  // 2. Two orders. The second one takes the month to its target of 100.
  for (const quantity of [6, 5]) {
    const saved = await call(token, "create_order", { customer: "Corner Shop", orderDate: `${MONTH}-10`, items: [{ product: "Tea", quantity }] });
    expect(saved.result?.isError, JSON.stringify(saved)).toBeFalsy();
  }

  // 3. The event.
  const { events } = await poll(cursor);
  expect(events).toHaveLength(1);
  const { month, total, threshold } = events[0]!.data;
  expect({ month, total, threshold }).toEqual({ month: MONTH, total: 110, threshold: 100 });

  // 4. The chart: a tool that only reads, with a widget.
  const tools = (await rpc(token, "tools/list")).result!.tools as unknown as { name: string; annotations?: { readOnlyHint?: boolean }; _meta?: { ui?: { resourceUri?: string } } }[];
  const summaryTool = tools.find((t) => t.name === "get_sales_summary")!;
  expect(summaryTool.annotations?.readOnlyHint).toBe(true);
  expect(summaryTool._meta?.ui?.resourceUri).toMatch(/^ui:\/\//);
  const summary = await call(token, "get_sales_summary", { groupBy: "product", from: `${month}-01`, to: `${month}-30`, top: 5 });
  expect(JSON.stringify(summary.result?.structuredContent)).toContain("110");

  // 5. The report, which the person asked for in advance: a task, followed until it is done.
  const handle = (await rpc(token, "tools/call", { name: "generate_sales_report", arguments: { from: month, to: month } }, WITH_TASKS)).result as unknown as { resultType: string; taskId: string };
  expect(handle.resultType).toBe("task");
  const [run] = await runs.get();
  await run!.waitForStepResult({ name: "save report" });
  const done = (await rpc(token, "tasks/get", { taskId: handle.taskId }, WITH_TASKS)).result;
  expect(done).toMatchObject({ status: "completed", result: { structuredContent: { report: { result: { orders: 2, revenue: 110 } } } } });
});
