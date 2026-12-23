import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { countMonths, monthsToPeriod, reportName } from "../src/reports/period";
import { WITH_TASKS, addMember, asTenant, call, createUser, ensureCompany, mintToken, rpc } from "./helpers";

// Step 14, prompt 3: generate_sales_report as an MCP task, through /mcp, against step-14-dev. One test
// runs a real Workflow from start to end; the others write reports straight into the table.

const SUFFIX = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
const A = `zz_tasks_a_${SUFFIX}`;
const B = `zz_tasks_b_${SUFFIX}`;
const asOwner = (org: string, statements: [string, unknown[]?][]) => asTenant(env.MIGRATION_DATABASE_URL, org, statements);

beforeAll(async () => {
  if (!env.CONNECTOR_DATABASE_URL || !env.MIGRATION_DATABASE_URL) {
    throw new Error("These tests need CONNECTOR_DATABASE_URL and MIGRATION_DATABASE_URL for step-14-dev in .dev.vars.");
  }
  for (const org of [A, B]) await ensureCompany(org, `Tasks ${org}`);
  // One order on the first day of every month of 2025, 9.00 each, and one on 30 June.
  await asOwner(A, [[
    `WITH c AS (INSERT INTO categories (org_id, name) VALUES ($1, 'Pantry') RETURNING category_id),
          p AS (INSERT INTO products (org_id, name, category_id, list_price) SELECT $1, 'Tea', category_id, 4.5 FROM c RETURNING product_id),
          cu AS (INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Corner Shop', 'corner@tasks.example', 'Karachi') RETURNING customer_id),
          o AS (INSERT INTO orders (org_id, order_number, customer_id, order_date)
                SELECT $1, 'SO-' || n, customer_id, CASE WHEN n = 13 THEN DATE '2025-06-30' ELSE make_date(2025, n, 1) END FROM cu, generate_series(1, 13) AS n RETURNING order_id)
     INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) SELECT $1, order_id, 1, product_id, 2, 4.5 FROM o, p`,
    [A],
  ]]);
});

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  if (!env.MIGRATION_DATABASE_URL) return;
  for (const org of [A, B]) await asOwner(org, ["reports", "order_items", "orders", "products", "customers", "categories"].map((t) => [`DELETE FROM ${t} WHERE org_id = $1`, [org]]));
});

async function person(role: "admin" | "member", ...orgs: string[]) {
  const { userId } = await createUser("Tara Tasks");
  for (const org of orgs) await addMember(userId, org, role);
  return { userId, token: (org: string) => mintToken({ sub: userId, org_id: org }) };
}

const EMPTY = { year: 2025, orders: 0, revenue: 0, averageOrderValue: 0, months: [], topProducts: [], otherProducts: { count: 0, revenue: 0 }, topCustomers: [], otherCustomers: { count: 0, revenue: 0 } };

async function seed(org: string, userId: string, { status = "running", reason = null as string | null, built = ["ready", "published"].includes(status) } = {}): Promise<string> {
  const id = crypto.randomUUID();
  await asOwner(org, [[
    `INSERT INTO reports (org_id, report_id, created_by, report_year, status, status_reason, report, saved_at, approved_by, ended_at)
     VALUES ($1, $2, $3, 2025, $4::text, $5, $6::jsonb, CASE WHEN $6::jsonb IS NULL THEN NULL ELSE now() END,
             CASE WHEN $4::text = 'published' THEN 'someone' END, CASE WHEN $4::text IN ('running', 'waiting', 'ready') THEN NULL ELSE now() END)`,
    [org, id, userId, status, reason, built ? JSON.stringify(EMPTY) : null],
  ]]);
  return id;
}

type Task = { resultType: string; taskId: string; status: string; statusMessage?: string; createdAt: string; lastUpdatedAt: string; ttlMs: number | null; pollIntervalMs: number; error?: { code: number; message: string }; result?: { content: { text: string }[]; structuredContent: { report: Record<string, unknown> } } };
type TaskReply = { result?: Task; error?: { code: number; message: string; data?: unknown } };

const generate = async (token: string, from = "2025-01", to = "2025-06") =>
  (await rpc(token, "tools/call", { name: "generate_sales_report", arguments: { from, to } }, WITH_TASKS)) as unknown as TaskReply & { result?: { isError?: boolean; content?: { text: string }[] } };
const get = async (token: string, taskId: string) => (await rpc(token, "tasks/get", { taskId }, WITH_TASKS)) as unknown as TaskReply;
// Neon rows without a Workflow run behind them: say what the run would.
const pretendRun = (status: string) => vi.spyOn(env.SALES_REPORTS, "get").mockResolvedValue({ status: async () => ({ status }) } as unknown as WorkflowInstance);

describe("the days a report covers", () => {
  it("knows how long each month is, how many months there are, and what to call it", () => {
    expect(monthsToPeriod("2024-02", "2024-02")).toEqual({ from: "2024-02-01", to: "2024-02-29" });
    expect(monthsToPeriod("2025-01", "2025-12")).toEqual({ from: "2025-01-01", to: "2025-12-31" });
    expect(countMonths(monthsToPeriod("2025-03", "2025-03"))).toBe(1);
    expect(countMonths(monthsToPeriod("2024-07", "2025-12"))).toBe(18);
    expect(reportName(monthsToPeriod("2025-01", "2025-12"))).toBe("The 2025 sales report");
    expect(reportName(monthsToPeriod("2025-03", "2025-08"))).toBe("The sales report for 2025-03 to 2025-08");
  });
});

describe("a client with the Tasks extension", () => {
  it("is told that the server supports it", async () => {
    const reply = (await rpc(await (await person("member", A)).token(A), "server/discover", {}, WITH_TASKS)) as unknown as { result: { capabilities: { extensions: object } } };
    expect(reply.result.capabilities.extensions).toMatchObject({ "io.modelcontextprotocol/tasks": {} });
  });

  it("gets a task at once, follows it, and collects the report for exactly those months", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const tara = await person("member", A);
    const token = await tara.token(A);
    const { result: handle } = await generate(token);
    expect(handle).toMatchObject({ resultType: "task", status: "working", ttlMs: null, pollIntervalMs: 5000 });
    expect(handle!.result).toBeUndefined();

    const [run] = await runs.get();
    await run!.waitForStepResult({ name: "save report" });
    const { result: done } = await get(token, handle!.taskId);
    // Seven orders: the first of each month, and 30 June, the last day. Not July.
    expect(done).toMatchObject({
      resultType: "complete", taskId: handle!.taskId, status: "completed",
      result: { structuredContent: { report: { from: "2025-01-01", to: "2025-06-30", status: "ready", result: { orders: 7, revenue: 63 } } } },
    });
    expect(done!.result!.content[0]!.text).toContain("The sales report for 2025-01 to 2025-06 is built");
    // The plain status tool shows the same report.
    expect((await call(token, "get_report_status", { runId: handle!.taskId })).result!.structuredContent).toEqual(done!.result!.structuredContent);
  });

  it("the task is real before its handle is sent, and the run carries the signed-in person's envelope", async () => {
    const create = vi.spyOn(env.SALES_REPORTS, "create").mockResolvedValue({} as WorkflowInstance);
    pretendRun("queued");
    const tara = await person("member", A);
    const token = await tara.token(A);
    const { result: handle } = await generate(token);
    expect(create.mock.calls[0]![0]).toMatchObject({ id: handle!.taskId, params: { period: { from: "2025-01-01", to: "2025-06-30" }, tenant: { orgId: A, userId: tara.userId } } });
    expect((await get(token, handle!.taskId)).result).toMatchObject({ status: "working", statusMessage: "Starting" });
  });

  it("gets a plain error, not a task, when nothing was started", async () => {
    const create = vi.spyOn(env.SALES_REPORTS, "create").mockRejectedValue(new Error("internal-workflows-host down"));
    const token = await (await person("member", A)).token(A);
    const failed = await generate(token);
    expect(failed.result).toMatchObject({ resultType: "complete", isError: true });
    expect(JSON.stringify(failed)).not.toContain("internal-workflows-host");
    create.mockClear();
    const next = `${new Date().getUTCFullYear() + 1}-01`;
    for (const [from, to, text] of [["2025-06", "2025-01", "Swap them"], ["2025-01", next, "hasn't started yet"], ["2024-01", "2025-06", "18 months"], ["2025-13", "2025-13", "YYYY-MM"]] as const) {
      const reply = await generate(token, from, to);
      expect(JSON.stringify(reply), `${from} to ${to}`).toContain(text);
      expect(reply.result?.status, `${from} to ${to}`).toBeUndefined();
    }
    expect(create).not.toHaveBeenCalled();
  });
});

describe("tasks/get", () => {
  it("maps every state of a report to a task state", async () => {
    pretendRun("running");
    const tara = await person("member", A);
    const token = await tara.token(A);
    const task = async (s: Parameters<typeof seed>[2]) => (await get(token, await seed(A, tara.userId, s))).result!;
    expect(await task({})).toMatchObject({ status: "working", statusMessage: "Starting" });
    expect(await task({ status: "failed", reason: "Start a new report." })).toMatchObject({ status: "failed", error: { code: -32603, message: "Start a new report." } });
    expect(await task({ status: "refused", reason: "No longer a member." })).toMatchObject({ status: "cancelled", statusMessage: "No longer a member." });
    expect(await task({ status: "cancelled", reason: "Not needed." })).toMatchObject({ status: "cancelled" });
    // Once the report is built the task has completed, whatever happens to the report afterwards.
    for (const s of ["ready", "published", "expired", "refused", "failed"]) expect(await task({ status: s, built: true }), s).toMatchObject({ status: "completed" });
  });

  it("notices a run that died without saying so, but not one it merely can't reach", async () => {
    const tara = await person("member", A);
    const token = await tara.token(A);
    const id = await seed(A, tara.userId);
    pretendRun("errored");
    expect((await get(token, id)).result).toMatchObject({ status: "failed", error: { code: -32603 } });
    vi.spyOn(env.SALES_REPORTS, "get").mockRejectedValue(new Error("not reachable"));
    expect((await get(token, id)).result).toMatchObject({ status: "working" });
  });

  it("gives a stranger the same answer as for a made-up ID: another company's task, or a colleague's", async () => {
    const both = await person("admin", A, B);
    const token = await both.token(A);
    const madeUp = await get(token, crypto.randomUUID());
    expect(madeUp.error).toMatchObject({ code: -32602, message: expect.stringContaining("Task not found") });
    for (const status of ["running", "published"]) expect((await get(token, await seed(B, both.userId, { status }))).error).toEqual(madeUp.error);
    expect((await get(token, "1 OR 1=1")).error).toEqual(madeUp.error);

    const colleague = await (await person("member", A)).token(A);
    // Even a published report: the colleague may read it with get_report_status, but the task isn't theirs.
    for (const status of ["ready", "published"]) {
      const id = await seed(A, both.userId, { status });
      expect((await get(colleague, id)).error, status).toEqual(madeUp.error);
      expect((await get(await (await person("admin", A)).token(A), id)).result, status).toMatchObject({ status: "completed" });
    }
  });
});

describe("a client without the Tasks extension", () => {
  it("gets the run ID in words, never a task, and can't use tasks/get", async () => {
    vi.spyOn(env.SALES_REPORTS, "create").mockResolvedValue({} as WorkflowInstance);
    const token = await (await person("member", A)).token(A);
    const reply = await call(token, "generate_sales_report", { from: "2025-01", to: "2025-06" });
    expect(reply.result).toMatchObject({ resultType: "complete", structuredContent: { from: "2025-01-01", to: "2025-06-30", status: "running" } });
    const runId = reply.result!.structuredContent!.runId as string;
    expect(reply.result!.content![0]!.text).toContain("get_report_status");
    expect((await call(token, "get_report_status", { runId })).result!.structuredContent).toMatchObject({ report: { status: "running" } });
  });
});
