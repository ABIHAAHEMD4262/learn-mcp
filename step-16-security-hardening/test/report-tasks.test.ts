import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { countMonths, monthsToPeriod, reportName } from "../src/reports/period";
import { sendConfirmation } from "../src/reports/confirm";
import { WITH_TASKS, addMember, asTenant, call, createUser, ensureCompany, mintToken, rawRpc, rpc } from "./helpers";

// Step 14, prompts 3 and 4: generate_sales_report as an MCP task, through /mcp, against step-16-dev.
// Some tests start a real Workflow run; the others write reports straight into the table.

const SUFFIX = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
const A = `zz_tasks_a_${SUFFIX}`;
const B = `zz_tasks_b_${SUFFIX}`;
const asOwner = (org: string, statements: [string, unknown[]?][]) => asTenant(env.MIGRATION_DATABASE_URL, org, statements);

beforeAll(async () => {
  if (!env.CONNECTOR_DATABASE_URL || !env.MIGRATION_DATABASE_URL) {
    throw new Error("These tests need CONNECTOR_DATABASE_URL and MIGRATION_DATABASE_URL for step-16-dev in .dev.vars.");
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

type Task = { resultType: string; taskId: string; status: string; statusMessage?: string; createdAt: string; lastUpdatedAt: string; ttlMs: number | null; pollIntervalMs: number; error?: { code: number; message: string }; inputRequests?: Record<string, { method: string; params: { message: string } }>; result?: { content: { text: string }[]; structuredContent: { report: Record<string, unknown> } } };
type TaskReply = { result?: Task; error?: { code: number; message: string; data?: unknown } };

const WITH_FORMS = { ...WITH_TASKS, elicitation: { form: {} } };
const generate = async (token: string, from = "2025-01", to = "2025-06", capabilities: object = WITH_TASKS, more: object = {}) =>
  (await rpc(token, "tools/call", { name: "generate_sales_report", arguments: { from, to, ...more } }, capabilities)) as unknown as TaskReply & { result?: { isError?: boolean; content?: { text: string }[]; structuredContent?: Record<string, unknown> } };
const get = async (token: string, taskId: string, capabilities: object = WITH_FORMS) => (await rpc(token, "tasks/get", { taskId }, capabilities)) as unknown as TaskReply;
const cancel = async (token: string, taskId: string) => (await rpc(token, "tasks/cancel", { taskId }, WITH_FORMS)) as unknown as TaskReply;
const answer = async (token: string, taskId: string, response: unknown, key = "confirm-size") => (await rpc(token, "tasks/update", { taskId, inputResponses: { [key]: response } }, WITH_FORMS)) as unknown as TaskReply;
const YES = { action: "accept", content: { confirm: true } };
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
    for (const [from, to, text] of [["2025-06", "2025-01", "Swap them"], ["2025-01", next, "hasn't started yet"], ["2019-01", "2025-06", "78 months"], ["2025-13", "2025-13", "YYYY-MM"]] as const) {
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
  it("gets the run ID in words, never a task", async () => {
    vi.spyOn(env.SALES_REPORTS, "create").mockResolvedValue({} as WorkflowInstance);
    const token = await (await person("member", A)).token(A);
    const reply = await call(token, "generate_sales_report", { from: "2025-01", to: "2025-06" });
    expect(reply.result).toMatchObject({ resultType: "complete", structuredContent: { from: "2025-01-01", to: "2025-06-30", status: "running" } });
    const runId = reply.result!.structuredContent!.runId as string;
    expect(reply.result!.content![0]!.text).toContain("get_report_status");
    expect((await call(token, "get_report_status", { runId })).result!.structuredContent).toMatchObject({ report: { status: "running" } });
  });
});

const lastRun = async (taskId: string) => (await env.SALES_REPORTS.get(taskId)).status();
const remove = (userId: string, org: string) => env.AUTH_DB.prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?').bind(userId, org).run();

describe("a report over more than a year", () => {
  // Starts one and brings it to its question. 18 months, and all 13 orders.
  async function waiting(token: string, runs: Awaited<ReturnType<typeof introspectWorkflow>>) {
    const { result: handle } = await generate(token, "2024-07", "2025-12", WITH_FORMS);
    expect(handle).toMatchObject({ resultType: "task", status: "working" });
    const run = (await runs.get()).at(-1)!;
    await run.waitForStepResult({ name: "prepare" });
    return { id: handle!.taskId, run };
  }

  it("asks the person who started it, stating the size, and builds it after a yes", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const tara = await person("member", A);
    const token = await tara.token(A);
    const { id, run } = await waiting(token, runs);

    const asked = (await get(token, id)).result!;
    expect(asked).toMatchObject({ status: "input_required", inputRequests: { "confirm-size": { method: "elicitation/create", params: { mode: "form", requestedSchema: { required: ["confirm"] } } } } });
    expect(asked.inputRequests!["confirm-size"]!.params.message).toContain("covers 18 months and 13 orders");
    // An admin sees that it waits, but is not asked and can't answer. An app without forms isn't asked either.
    const admin = await (await person("admin", A)).token(A);
    expect((await get(admin, id)).result).toMatchObject({ status: "working", statusMessage: "Waiting for a yes to such a big report" });
    expect((await answer(admin, id, YES)).error).toMatchObject({ code: -32602, message: expect.stringContaining("Only the person who started") });
    expect((await get(token, id, WITH_TASKS)).result).toMatchObject({ status: "working" });
    // An answer to some other question, and one that doesn't fit the form, leave the question open.
    expect((await answer(token, id, YES, "something-else")).result).toEqual(expect.objectContaining({ resultType: "complete" }));
    expect((await answer(token, id, { action: "accept", content: {} })).error).toMatchObject({ code: -32602 });
    expect((await get(token, id)).result).toMatchObject({ status: "input_required" });

    expect((await answer(token, id, YES)).result).toMatchObject({ resultType: "complete" });
    await run.waitForStepResult({ name: "save report" });
    expect((await get(token, id)).result).toMatchObject({ status: "completed", result: { structuredContent: { report: { from: "2024-07-01", to: "2025-12-31", result: { orders: 13, revenue: 117 } } } } });
  });

  it.each([
    ["a no", { action: "decline" }],
    ["a closed form", { action: "cancel" }],
    ["a form sent without the tick", { action: "accept", content: { confirm: false } }],
  ])("%s cancels it, and nothing is built", async (_, response) => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const token = await (await person("member", A)).token(A);
    const { id, run } = await waiting(token, runs);
    await answer(token, id, response);
    await run.waitForStatus("complete");
    expect((await get(token, id)).result).toMatchObject({ status: "cancelled", statusMessage: expect.stringContaining("chose not to") });
  });

  it("a person removed while it waited: their token stops working, and a yes that was already on its way doesn't build it", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const tara = await person("member", A);
    const token = await tara.token(A);
    const { id, run } = await waiting(token, runs);
    await remove(tara.userId, A);
    await expect(answer(token, id, YES)).rejects.toThrow("HTTP 403");
    // The yes they sent just before: it reaches the run after the removal.
    await sendConfirmation({ orgId: A, userId: tara.userId, role: "member", tier: "shared", requestId: "test" }, id, true);
    await run.waitForStatus("complete");
    const admin = await (await person("admin", A)).token(A);
    expect((await get(admin, id)).result).toMatchObject({ status: "cancelled", statusMessage: expect.stringContaining("no longer a member") });
  });

  it("an answer in someone else's name doesn't count, even if it reaches the run", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const token = await (await person("member", A)).token(A);
    const { id, run } = await waiting(token, runs);
    const other = await person("admin", A);
    await sendConfirmation({ orgId: A, userId: other.userId, role: "admin", tier: "shared", requestId: "test" }, id, true);
    await run.waitForStatus("complete");
    expect((await get(token, id)).result).toMatchObject({ status: "cancelled", statusMessage: expect.stringContaining("didn't come from the person") });
  });

  it("no answer within a day cancels it", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    await runs.modifyAll((m) => m.forceEventTimeout({ name: "wait for confirmation" }));
    const token = await (await person("member", A)).token(A);
    const { id, run } = await waiting(token, runs);
    await run.waitForStatus("complete");
    expect((await get(token, id)).result).toMatchObject({ status: "cancelled", statusMessage: expect.stringContaining("within a day") });
  });

  it("without forms the tool asks in words first, and starts only when confirmed", async () => {
    const create = vi.spyOn(env.SALES_REPORTS, "create").mockResolvedValue({} as WorkflowInstance);
    const token = await (await person("member", A)).token(A);
    let confirmationToken: unknown;
    for (const capabilities of [{}, WITH_TASKS, { ...WITH_TASKS, elicitation: { url: {} } }]) {
      const asked = await generate(token, "2024-07", "2025-12", capabilities);
      expect(asked.result, JSON.stringify(capabilities)).toMatchObject({ resultType: "complete", structuredContent: { status: "needs_confirmation", months: 18, orders: 13 } });
      confirmationToken = asked.result?.structuredContent?.confirmationToken;
    }
    expect(create).not.toHaveBeenCalled();
    expect((await generate(token, "2024-07", "2025-12", WITH_TASKS, { confirmationToken })).result).toMatchObject({ resultType: "task" });
    expect(create.mock.calls[0]![0]!.params).not.toHaveProperty("askFirst");
    // With forms the person is asked all the same: the model can't answer for them.
    await generate(token, "2024-07", "2025-12", WITH_FORMS, { confirmationToken });
    expect(create.mock.calls[1]![0]!.params).toMatchObject({ askFirst: true });
  });
});

describe("tasks/cancel", () => {
  it("terminates the Workflow run, and cancelling again changes nothing", async () => {
    // No introspector here: it would hide how the run really ended.
    const token = await (await person("member", A)).token(A);
    const { result: handle } = await generate(token, "2024-07", "2025-12", WITH_FORMS);
    const id = handle!.taskId;
    await expect.poll(async () => (await get(token, id)).result?.status, { timeout: 40_000, interval: 500 }).toBe("input_required");
    expect((await cancel(token, id)).result).toMatchObject({ resultType: "complete" });
    expect((await lastRun(id)).status).toBe("terminated");
    const after = (await get(token, id)).result!;
    expect(after).toMatchObject({ status: "cancelled", statusMessage: "The person who started it cancelled it." });
    expect((await cancel(token, id)).result).toMatchObject({ resultType: "complete" });
    expect((await answer(token, id, YES)).result).toMatchObject({ resultType: "complete" });
    expect((await get(token, id)).result).toEqual(after);
    expect((await call(token, "get_report_status", { runId: id })).result!.content![0]!.text).toContain("was cancelled before it was built");
  });

  it("stops a run that can't be terminated: the run sees the cancelled row and saves nothing", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    await runs.modifyAll(async (m) => { await m.disableRetryDelays(); await m.mockStepError({ name: "read orders page 1" }, new Error("Neon went away"), 2); });
    const tara = await person("member", A);
    const id = await seed(A, tara.userId, { status: "cancelled" });
    await env.SALES_REPORTS.create({ id, params: { tenant: { orgId: A, userId: tara.userId, requestId: "test" }, year: 2025 } });
    const [run] = await runs.get();
    await run!.waitForStatus("complete");
    expect((await get(await tara.token(A), id)).result).toMatchObject({ status: "cancelled" });
  });

  it("leaves a finished report, and its run, alone", async () => {
    const instance = vi.spyOn(env.SALES_REPORTS, "get");
    const tara = await person("member", A);
    const token = await tara.token(A);
    for (const status of ["ready", "published"]) {
      const id = await seed(A, tara.userId, { status });
      expect((await cancel(token, id)).result, status).toMatchObject({ resultType: "complete" });
      expect((await get(token, id)).result, status).toMatchObject({ status: "completed" });
    }
    expect(instance).not.toHaveBeenCalled();
  });

  it("an admin can cancel a colleague's task", async () => {
    const id = await seed(A, (await person("member", A)).userId);
    vi.spyOn(env.SALES_REPORTS, "get").mockResolvedValue({ terminate: async () => {} } as unknown as WorkflowInstance);
    const admin = await (await person("admin", A)).token(A);
    await cancel(admin, id);
    expect((await get(admin, id)).result).toMatchObject({ status: "cancelled", statusMessage: "An admin of the company cancelled it." });
  });

  it("a stranger can't cancel or answer: another company's task, or a colleague's, looks like a made-up one", async () => {
    const instance = vi.spyOn(env.SALES_REPORTS, "get");
    const both = await person("admin", A, B);
    const token = await both.token(A);
    const colleague = await (await person("member", A)).token(A);
    const madeUp = (await get(token, crypto.randomUUID())).error;
    const targets = [[token, await seed(B, both.userId, { status: "waiting" })], [colleague, await seed(A, both.userId, { status: "waiting" })], [token, crypto.randomUUID()]] as const;
    for (const [as, id] of targets) {
      expect((await cancel(as, id)).error).toEqual(madeUp);
      expect((await answer(as, id, YES)).error).toEqual(madeUp);
    }
    expect(instance).not.toHaveBeenCalled();
    const [[row]] = await asOwner(B, [["SELECT status FROM reports WHERE org_id = $1 AND report_id = $2", [B, targets[0][1]]]]);
    expect(row).toEqual({ status: "waiting" });
  });
});

describe("a client that didn't declare Tasks on this request", () => {
  it("is refused on every tasks method, and told what is missing", async () => {
    const tara = await person("member", A);
    const token = await tara.token(A);
    const id = await seed(A, tara.userId);
    for (const [method, params] of [["tasks/get", {}], ["tasks/cancel", {}], ["tasks/update", { inputResponses: {} }]] as const) {
      const response = await rawRpc(token, method, { taskId: id, ...params });
      expect(response, method).toContain("-32021");
      expect(response, method).toContain("io.modelcontextprotocol/tasks");
    }
  });
});
