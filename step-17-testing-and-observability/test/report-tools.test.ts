import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type Reply, addMember, asTenant, call, callAndConfirm, createUser, ensureCompany, mintToken, rpc } from "./helpers";

// Step 13, prompt 4: generate_sales_report and get_report_status, through /mcp, against step-17-dev. Prompt 5: approve_report too.
// The first test runs a real Workflow from start to end; the others write reports straight into the
// table, in every state one can be in.

const SUFFIX = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
const A = `zz_rtools_a_${SUFFIX}`;
const B = `zz_rtools_b_${SUFFIX}`;
const asOwner = (org: string, statements: [string, unknown[]?][]) => asTenant(env.MIGRATION_DATABASE_URL, org, statements);

beforeAll(async () => {
  if (!env.CONNECTOR_DATABASE_URL || !env.MIGRATION_DATABASE_URL) {
    throw new Error("These tests need CONNECTOR_DATABASE_URL and MIGRATION_DATABASE_URL for step-17-dev in .dev.vars.");
  }
  for (const org of [A, B]) await ensureCompany(org, `Report tools ${org}`);
  await asOwner(A, [[
    `WITH c AS (INSERT INTO categories (org_id, name) VALUES ($1, 'Pantry') RETURNING category_id),
          p AS (INSERT INTO products (org_id, name, category_id, list_price) SELECT $1, 'Tea', category_id, 4.5 FROM c RETURNING product_id),
          cu AS (INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Corner Shop', 'corner@rtools.example', 'Karachi') RETURNING customer_id),
          o AS (INSERT INTO orders (org_id, order_number, customer_id, order_date)
                SELECT $1, 'SO-' || n, customer_id, make_date(2025, n, 1) FROM cu, generate_series(1, 3) AS n RETURNING order_id)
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
  const { userId } = await createUser("Rita Reports");
  for (const org of orgs) await addMember(userId, org, role);
  return { userId, token: (org: string) => mintToken({ sub: userId, org_id: org }) };
}

const EMPTY = { year: 2025, orders: 0, revenue: 0, averageOrderValue: 0, months: [], topProducts: [], otherProducts: { count: 0, revenue: 0 }, topCustomers: [], otherCustomers: { count: 0, revenue: 0 } };

async function seed(org: string, userId: string, { status = "running", reason = null as string | null, age = "0 seconds" } = {}): Promise<string> {
  const id = crypto.randomUUID();
  const built = status === "ready" || status === "published";
  await asOwner(org, [[
    `INSERT INTO reports (org_id, report_id, created_by, report_year, status, status_reason, report, saved_at, approved_by, created_at, updated_at, ended_at)
     VALUES ($1, $2, $3, 2025, $4::text, $5, $6::jsonb, CASE WHEN $6::jsonb IS NULL THEN NULL ELSE now() END,
             CASE WHEN $4::text = 'published' THEN 'someone' END, now() - $7::interval, now() - $7::interval, CASE WHEN $4::text IN ('running', 'ready') THEN NULL ELSE now() END)`,
    [org, id, userId, status, reason, built ? JSON.stringify(EMPTY) : null, age],
  ]]);
  return id;
}

function ok(reply: Reply) {
  expect(reply.result?.isError, JSON.stringify(reply.result?.content ?? reply.error)).toBeFalsy();
  return { report: reply.result?.structuredContent?.report, text: reply.result?.content?.[0]?.text ?? "", data: reply.result?.structuredContent };
}
const status = async (token: string, runId?: string) => call(token, "get_report_status", runId ? { runId } : {});

describe("generate_sales_report", () => {
  it("answers at once with a run ID; the run then builds the report, and the status tool shows it", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const rita = await person("member", A);
    const token = await rita.token(A);
    const started = ok(await call(token, "generate_sales_report", { from: "2025-01", to: "2025-12" }));
    expect(started.data).toMatchObject({ from: "2025-01-01", to: "2025-12-31", status: "running" });
    expect(started.text).toContain("isn't ready yet");

    const [run] = await runs.get();
    await run!.waitForStepResult({ name: "save report" });
    const runId = started.data!.runId as string;
    const done = ok(await status(token, runId));
    expect(done.report).toMatchObject({
      runId, year: 2025, status: "ready", statusReason: null, stalled: false, currency: "USD",
      result: { orders: 3, revenue: 27, averageOrderValue: 9, topProducts: [{ product: "Tea", units: 6, revenue: 27 }], topCustomers: [{ customer: "Corner Shop", orders: 3 }] },
    });
    expect(done.text).toContain("waits for an admin's approval");
    expect(done.text).toContain("3 orders, revenue 27.00");
  });

  it("the run carries the envelope of the signed-in person, whatever the arguments say", async () => {
    const create = vi.spyOn(env.SALES_REPORTS, "create").mockResolvedValue({} as WorkflowInstance);
    const rita = await person("member", A);
    ok(await call(await rita.token(A), "generate_sales_report", { from: "2025-01", to: "2025-12", orgId: B, userId: "someone-else" }));
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]![0]).toMatchObject({ params: { year: 2025, tenant: { orgId: A, userId: rita.userId, requestId: expect.any(String) } } });
  });

  it("refuses months that haven't started, or aren't months, and starts nothing", async () => {
    const create = vi.spyOn(env.SALES_REPORTS, "create");
    const token = await (await person("member", A)).token(A);
    for (const month of [`${new Date().getUTCFullYear() + 1}-01`, "1999-01", "2025-13", "2025-01; DROP TABLE reports"]) {
      const reply = await call(token, "generate_sales_report", { from: month, to: month });
      expect(reply.result?.isError ?? Boolean(reply.error), month).toBe(true);
    }
    expect(create).not.toHaveBeenCalled();
    expect(ok(await status(token)).report).toBeNull();
  });

  it("if the run can't be started, says so and marks the report failed, so nobody waits for it", async () => {
    vi.spyOn(env.SALES_REPORTS, "create").mockRejectedValue(new Error("internal-workflows-host down"));
    const token = await (await person("member", A)).token(A);
    const reply = await call(token, "generate_sales_report", { from: "2025-01", to: "2025-12" });
    expect(reply.result?.isError).toBe(true);
    expect(JSON.stringify(reply)).not.toContain("internal-workflows-host");
    expect(ok(await status(token)).report).toMatchObject({ status: "failed", result: null });
  });
});

describe("get_report_status", () => {
  it("explains every way a report can end", async () => {
    const rita = await person("member", A);
    const token = await rita.token(A);
    const text = async (s: Parameters<typeof seed>[2]) => ok(await status(token, await seed(A, rita.userId, s))).text;
    expect(await text({})).toMatch(/still being built\. Now: Starting\./);
    expect(await text({ age: "2 days" })).toMatch(/stopped by itself.*Start a new one/);
    expect(await text({ status: "published" })).toMatch(/Everyone in the company can see it/);
    expect(await text({ status: "refused", reason: "No longer an admin." })).toMatch(/not published\. No longer an admin/);
    expect(await text({ status: "expired", reason: "Seven days passed." })).toMatch(/not approved in time.*Seven days/);
    expect(await text({ status: "failed", reason: "Try again." })).toMatch(/could not be finished\. It was at: Starting\. Try again/);
  });

  it("without an ID shows the user's own latest report, or says there are none", async () => {
    const rita = await person("admin", A);
    const token = await rita.token(A);
    await seed(A, (await person("member", A)).userId, { status: "published" });
    expect(ok(await status(token)).report).toBeNull();
    await seed(A, rita.userId, { age: "1 hour" });
    const latest = await seed(A, rita.userId, { age: "1 minute" });
    expect(ok(await status(token)).report).toMatchObject({ runId: latest });
  });

  it("before it is published only the starter and admins can see a report; afterwards the whole company", async () => {
    const starter = await person("member", A);
    const colleague = await (await person("member", A)).token(A);
    const admin = await (await person("admin", A)).token(A);
    const waiting = await seed(A, starter.userId, { status: "ready" });
    const published = await seed(A, starter.userId, { status: "published" });
    expect(ok(await status(admin, waiting)).report).toMatchObject({ status: "ready" });
    expect(ok(await status(colleague, published)).report).toMatchObject({ status: "published" });
    const hidden = await status(colleague, waiting);
    expect(hidden.result?.isError).toBe(true);
    // Exactly the same answer as for an ID that doesn't exist.
    expect(hidden.result).toEqual((await status(colleague, crypto.randomUUID())).result);
  });

  it("never shows another company's report, published or not, even to an admin of both", async () => {
    const both = await person("admin", A, B);
    const tokenA = await both.token(A);
    const madeUp = await status(tokenA, crypto.randomUUID());
    for (const state of ["ready", "published"]) {
      const inB = await seed(B, both.userId, { status: state });
      expect((await status(tokenA, inB)).result).toEqual(madeUp.result);
      expect(ok(await status(await both.token(B), inB)).report).toMatchObject({ status: state });
    }
    expect(ok(await status(tokenA)).report).toBeNull();
  });

  it("refuses something that isn't a run ID, and both tools are annotated correctly", async () => {
    const token = await (await person("member", A)).token(A);
    const reply = await status(token, "1 OR 1=1");
    expect(reply.result?.isError ?? Boolean(reply.error)).toBe(true);
    const tools = (await rpc(token, "tools/list")).result?.tools ?? [];
    const notes = (name: string) => tools.find((t) => t.name === name)?.annotations;
    expect(notes("get_report_status")).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true });
    expect(notes("generate_sales_report")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
  });
});

describe("approve_report", () => {
  const approve = (token: string, runId: string) => callAndConfirm(token, "approve_report", { runId });

  it("start, approve and publish, all through the tools", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const starter = await (await person("member", A)).token(A);
    const boss = await person("admin", A);
    const admin = await boss.token(A);
    const runId = ok(await call(starter, "generate_sales_report", { from: "2025-01", to: "2025-12" })).data!.runId as string;
    const [run] = await runs.get();
    await run!.waitForStepResult({ name: "save report" });

    expect((await approve(starter, runId)).result?.content?.[0]?.text).toMatch(/^Forbidden: only company admins/);
    expect(ok(await approve(admin, runId)).data).toEqual({ runId, year: 2025, approval: "sent" });
    await run!.waitForStatus("complete");
    const colleague = await (await person("member", A)).token(A);
    expect(ok(await status(colleague, runId)).report).toMatchObject({ status: "published", result: { orders: 3 } });
    // A second approval has nothing to do.
    expect((await approve(admin, runId)).result?.content?.[0]?.text).toContain("already approved and published");
  });

  it("sends the approval in the envelope of the signed-in admin", async () => {
    const sendEvent = vi.fn(async () => {});
    vi.spyOn(env.SALES_REPORTS, "get").mockResolvedValue({ sendEvent } as unknown as WorkflowInstance);
    const boss = await person("admin", A);
    ok(await approve(await boss.token(A), await seed(A, "someone", { status: "ready" })));
    expect(sendEvent).toHaveBeenCalledExactlyOnceWith({ type: "report-approval", payload: { approver: { orgId: A, userId: boss.userId, requestId: expect.any(String) } } });
  });

  it("sends nothing for another company's report, a made-up ID, or a report that isn't waiting", async () => {
    const get = vi.spyOn(env.SALES_REPORTS, "get");
    const both = await person("admin", A, B);
    const token = await both.token(A);
    const inB = await approve(token, await seed(B, both.userId, { status: "ready" }));
    expect(inB.result?.isError).toBe(true);
    expect(inB.result).toEqual((await approve(token, crypto.randomUUID())).result);
    for (const [state, text] of [["running", "still being built"], ["refused", "was stopped"], ["expired", "in time"], ["failed", "it failed"]] as const) {
      const reply = await approve(token, await seed(A, both.userId, { status: state }));
      expect(reply.result?.isError, state).toBe(true);
      expect(reply.result?.content?.[0]?.text).toContain(text);
    }
    expect(get).not.toHaveBeenCalled();
  });

  it("says so when the approval can't be delivered, and the report keeps waiting", async () => {
    vi.spyOn(env.SALES_REPORTS, "get").mockRejectedValue(new Error("internal-workflows-host down"));
    const token = await (await person("admin", A)).token(A);
    const waiting = await seed(A, "someone", { status: "ready" });
    const reply = await approve(token, waiting);
    expect(reply.result?.isError).toBe(true);
    expect(JSON.stringify(reply)).not.toContain("internal-workflows-host");
    expect(ok(await status(token, waiting)).report).toMatchObject({ status: "ready" });
  });
});
