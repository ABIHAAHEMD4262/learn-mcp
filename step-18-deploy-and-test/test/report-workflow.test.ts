import { introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ORDERS_PER_PAGE, type SalesReport } from "../src/reports/totals";
import { addMember, asTenant, call, createUser, ensureCompany, mintToken } from "./helpers";

// Step 13, prompts 3 and 5: the report Workflow, against step-18-dev. Each test records a report the way
// generate_sales_report will, starts a real run in the local Workflows engine, and waits for it to end.
// A and B are on the shared tier; C has its own database.

const SUFFIX = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
const ORDERS = ORDERS_PER_PAGE + 20; // two pages
const COMPANIES = {
  A: { orgId: `zz_report_a_${SUFFIX}`, url: () => env.MIGRATION_DATABASE_URL, orders: ORDERS },
  B: { orgId: `zz_report_b_${SUFFIX}`, url: () => env.MIGRATION_DATABASE_URL, orders: 3 },
  C: { orgId: `zz_report_c_${SUFFIX}`, url: () => env.ENTERPRISE_MIGRATION_DATABASE_URL, orders: 5 },
};
type Name = keyof typeof COMPANIES;
const YEAR = 2025;

const asOwner = (name: Name, statements: [string, unknown[]?][]) => asTenant(COMPANIES[name].url(), COMPANIES[name].orgId, statements);

beforeAll(async () => {
  if (!env.CONNECTOR_DATABASE_URL || !env.MIGRATION_DATABASE_URL) {
    throw new Error("These tests need CONNECTOR_DATABASE_URL and MIGRATION_DATABASE_URL for step-18-dev in .dev.vars.");
  }
  for (const name of ["A", "B", "C"] as const) {
    const { orgId, orders } = COMPANIES[name];
    await ensureCompany(orgId, `Report test ${name}`);
    await asOwner(name, [
      [
        `WITH c AS (INSERT INTO categories (org_id, name) VALUES ($1, 'Pantry') RETURNING category_id)
         INSERT INTO products (org_id, name, category_id, list_price) SELECT $1, $2 || ' product ' || n, category_id, 1 FROM c, generate_series(1, 12) AS n`,
        [orgId, name],
      ],
      [
        `INSERT INTO customers (org_id, name, email, city)
         SELECT $1, $2 || ' customer ' || n, lower($2) || n || '@report.example', 'Karachi' FROM generate_series(1, 12) AS n`,
        [orgId, name],
      ],
      // One order a day, starting again each year-end, so every month has some. Prices end in .10, .20
      // and so on, which a careless sum of decimals gets wrong.
      [
        `WITH cu AS (SELECT customer_id, row_number() OVER (ORDER BY customer_id) AS n FROM customers WHERE org_id = $1),
              p AS (SELECT product_id, row_number() OVER (ORDER BY product_id) AS n FROM products WHERE org_id = $1),
              o AS (INSERT INTO orders (org_id, order_number, customer_id, order_date)
                    SELECT $1, 'SO-' || lpad(g::text, 5, '0'), cu.customer_id, make_date($3::int, 1, 1) + (g % 365)
                    FROM generate_series(1, $2::int) AS g JOIN cu ON cu.n = g % 12 + 1
                    RETURNING order_id)
         INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
         SELECT $1, o.order_id, line, p.product_id, line, 0.10 * p.n
         FROM o CROSS JOIN generate_series(1, 2) AS line JOIN p ON p.n = (o.order_id + line) % 12 + 1`,
        [orgId, orders, YEAR],
      ],
      // The day before and the day after the year: never in the report.
      [
        `INSERT INTO orders (org_id, order_number, customer_id, order_date)
         SELECT $1, 'edge-' || d, (SELECT min(customer_id) FROM customers WHERE org_id = $1), d FROM unnest($2::date[]) AS d`,
        [orgId, [`${YEAR - 1}-12-31`, `${YEAR + 1}-01-01`]],
      ],
      [
        `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
         SELECT $1, order_id, 1, (SELECT min(product_id) FROM products WHERE org_id = $1), 1, 99999 FROM orders WHERE org_id = $1 AND order_number LIKE 'edge-%'`,
        [orgId],
      ],
    ]);
  }
  await env.AUTH_DB.prepare(`INSERT INTO "tenants" ("org_id", "tier", "database_binding") VALUES (?, 'enterprise', 'HYPERDRIVE_ENTERPRISE')`)
    .bind(COMPANIES.C.orgId)
    .run();
});

afterAll(async () => {
  if (!env.MIGRATION_DATABASE_URL) return;
  for (const name of ["A", "B", "C"] as const) {
    await asOwner(name, ["reports", "order_items", "orders", "products", "customers", "categories"].map((t) => [`DELETE FROM ${t} WHERE org_id = $1`, [COMPANIES[name].orgId]]));
  }
});

const person = async (name: Name, role: "admin" | "member" = "member") => {
  const { userId } = await createUser("Rae Reporter");
  await addMember(userId, COMPANIES[name].orgId, role);
  return userId;
};

async function record(name: Name, userId: string, year = YEAR): Promise<string> {
  const reportId = crypto.randomUUID();
  await asOwner(name, [["INSERT INTO reports (org_id, report_id, created_by, report_year) VALUES ($1, $2, $3, $4)", [COMPANIES[name].orgId, reportId, userId, year]]]);
  return reportId;
}

const start = (name: Name, userId: string, reportId: string, year = YEAR) =>
  env.SALES_REPORTS.create({ id: reportId, params: { tenant: { orgId: COMPANIES[name].orgId, userId, requestId: "test" }, year } });

// The event approve_report sends, straight to the run. The approver's company can be a different one.
const approve = async (name: Name, reportId: string, userId: string, approverCompany: Name = name) =>
  (await env.SALES_REPORTS.get(reportId)).sendEvent({ type: "report-approval", payload: { approver: { orgId: COMPANIES[approverCompany].orgId, userId, requestId: "test" } } });

async function saved(name: Name, reportId: string) {
  const [[row]] = await asOwner(name, [
    ["SELECT status, current_step AS step, status_reason AS reason, report, approved_by AS approver, ended_at IS NOT NULL AS ended FROM reports WHERE org_id = $1 AND report_id = $2", [COMPANIES[name].orgId, reportId]],
  ]);
  return row as { status: string; step: string; reason: string | null; report: SalesReport | null; approver: string | null; ended: boolean } | undefined;
}

describe("a finished report", () => {
  it("covers every page, only that year, and agrees with get_sales_summary to the cent", async () => {
    const userId = await person("A");
    const reportId = await record("A", userId);
    await using run = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
    await start("A", userId, reportId);
    await run.waitForStepResult({ name: "save report" });

    const row = await saved("A", reportId);
    expect(row).toMatchObject({ status: "ready", step: "Waiting for an admin to approve it", reason: null, ended: false });
    const report = row!.report!;
    expect(report).toMatchObject({ year: YEAR, orders: ORDERS });
    expect(report.months).toHaveLength(12);
    // Twelve of each were sold: ten are named, and the other two are added together.
    expect([report.topProducts.length, report.otherProducts.count, report.topCustomers.length, report.otherCustomers.count]).toEqual([10, 2, 10, 2]);

    const token = await mintToken({ sub: userId, org_id: COMPANIES.A.orgId });
    const summary = async (groupBy: string) =>
      (await call(token, "get_sales_summary", { groupBy, from: `${YEAR}-01-01`, to: `${YEAR}-12-31`, top: 10 })).result!.structuredContent as {
        totals: { orders: number; revenue: number; averageOrderValue: number }; groups: Record<string, unknown>[]; otherRevenue: number;
      };
    const [byMonth, byProduct, byCustomer] = [await summary("month"), await summary("product"), await summary("customer")];
    expect({ orders: report.orders, revenue: report.revenue, averageOrderValue: report.averageOrderValue }).toEqual(byMonth.totals);
    expect(report.months).toEqual(byMonth.groups);
    expect(report.topProducts.map((p) => p.revenue)).toEqual(byProduct.groups.map((g) => g.revenue));
    expect(report.otherProducts.revenue).toBe(byProduct.otherRevenue);
    expect(report.topCustomers.map((c) => c.revenue)).toEqual(byCustomer.groups.map((g) => g.revenue));
    expect(report.otherCustomers.revenue).toBe(byCustomer.otherRevenue);
  });

  it("a year with no orders gives an empty report, not an error", async () => {
    const userId = await person("B");
    const reportId = await record("B", userId, 2001);
    await using run = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
    await start("B", userId, reportId, 2001);
    await run.waitForStepResult({ name: "save report" });
    expect((await saved("B", reportId))!.report).toMatchObject({ orders: 0, revenue: 0, averageOrderValue: 0, months: [], topProducts: [] });
  });
});

describe("retries", () => {
  it("a step that fails twice is tried again, and the report is still right", async () => {
    const userId = await person("A");
    const reportId = await record("A", userId);
    await using run = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
    await run.modify(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "read orders page 2" }, new Error("Neon went away"), 2);
      await m.mockStepError({ name: "save report" }, new Error("Neon went away"), 2);
    });
    await start("A", userId, reportId);
    await run.waitForStepResult({ name: "save report" });
    expect(await saved("A", reportId)).toMatchObject({ status: "ready", report: { orders: ORDERS } });
  });

  it("a step that keeps failing ends the report as failed, in plain words, without the server's own error", async () => {
    const userId = await person("A");
    const reportId = await record("A", userId);
    await using run = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
    await run.modify(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "read orders page 2" }, new Error("secret-host.neon.tech refused"));
    });
    await start("A", userId, reportId);
    await run.waitForStatus("errored");
    const row = await saved("A", reportId);
    expect(row).toMatchObject({ status: "failed", step: "Reading orders, page 2 of 2", report: null, ended: true });
    expect(row!.reason).toContain("Start a new report");
    expect(row!.reason).not.toContain("neon.tech");
  });

  it("saving twice keeps one report: the second save changes nothing", async () => {
    const userId = await person("B");
    const reportId = await record("B", userId);
    // No introspector here: it throws the run away at the end, and restart needs it.
    const status = (wanted: string) => expect.poll(async () => (await saved("B", reportId))?.status, { timeout: 40_000, interval: 500 }).toBe(wanted);
    await start("B", userId, reportId);
    await status("ready");
    const before = await saved("B", reportId);
    // The whole run again from the top, with no saved results: harsher than one repeated step.
    await (await env.SALES_REPORTS.get(reportId)).restart();
    await approve("B", reportId, await person("B", "admin"));
    await status("published");
    const { report, ended } = (await saved("B", reportId))!;
    expect({ report, ended }).toEqual({ report: before!.report, ended: true });
    const [[count]] = await asOwner("B", [["SELECT count(*)::int AS n FROM reports WHERE org_id = $1 AND report_id = $2", [COMPANIES.B.orgId, reportId]]]);
    expect(count).toEqual({ n: 1 });
  });
});

describe("whose report it is", () => {
  it("the starter was removed while it was running: nothing is saved, and the reason is recorded", async () => {
    const userId = await person("B");
    const reportId = await record("B", userId);
    await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?').bind(userId, COMPANIES.B.orgId).run();
    await using run = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
    await start("B", userId, reportId);
    await run.waitForStatus("complete");
    const row = await saved("B", reportId);
    expect(row).toMatchObject({ status: "refused", report: null, ended: true });
    expect(row!.reason).toContain("no longer a member");
  });

  it("a run can't touch another company's report, or one someone else started", async () => {
    const userId = await person("A");
    await addMember(userId, COMPANIES.B.orgId, "admin");
    for (const [envelopeCompany, starter] of [["B", userId], ["A", await person("A")]] as const) {
      const reportId = await record("A", userId);
      await using run = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
      await start(envelopeCompany, starter, reportId);
      await run.waitForStatus("errored");
      expect((await run.getError()).message).toContain("NonRetryableError"); // refused at once, not retried
      expect(await saved("B", reportId)).toBeUndefined();
      // The real owner's report is untouched: not saved, and not marked failed either.
      expect(await saved("A", reportId)).toMatchObject({ status: "running", step: "Starting", report: null });
    }
  });

  it("a company with its own database gets its report from there, and keeps it there", async () => {
    const userId = await person("C");
    const reportId = await record("C", userId);
    await using run = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
    await start("C", userId, reportId);
    await run.waitForStepResult({ name: "save report" });
    const row = await saved("C", reportId);
    expect(row).toMatchObject({ status: "ready", report: { orders: 5 } });
    expect(row!.report!.topProducts.every((p) => p.product.startsWith("C product"))).toBe(true);
    const [[shared]] = await asTenant(env.MIGRATION_DATABASE_URL, COMPANIES.C.orgId, [["SELECT count(*)::int AS n FROM reports WHERE org_id = $1", [COMPANIES.C.orgId]]]);
    expect(shared).toEqual({ n: 0 });
  });
});

describe("approval", () => {
  const change = (sql: string, userId: string) => env.AUTH_DB.prepare(sql).bind(userId, COMPANIES.B.orgId).run();
  const REMOVE = 'DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?';
  const DEMOTE = `UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`;

  it("waits, and an admin's approval publishes the report", async () => {
    const [starter, admin] = [await person("B"), await person("B", "admin")];
    const reportId = await record("B", starter);
    await using run = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
    await start("B", starter, reportId);
    await run.waitForStepResult({ name: "save report" });
    expect(await saved("B", reportId)).toMatchObject({ status: "ready", ended: false, approver: null });
    await approve("B", reportId, admin);
    await run.waitForStatus("complete");
    expect(await saved("B", reportId)).toMatchObject({ status: "published", step: "Published", ended: true, approver: admin, report: { orders: 3 } });
  });

  // The rights change after the approval was given and before the publish step's first successful
  // try: the step fails twice first, the way it would if Neon went away for a moment.
  it.each([
    ["the approver was demoted", "approver", DEMOTE, "approved this report is no longer an admin"],
    ["the approver was removed", "approver", REMOVE, "approved this report is no longer a member"],
    ["the starter was removed", "starter", REMOVE, "started this report is no longer a member"],
  ])("%s between approval and publish: the report is not published, and the reason is recorded", async (_, who, sql, reason) => {
    const people = { starter: await person("B"), approver: await person("B", "admin") };
    const reportId = await record("B", people.starter);
    await using run = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
    await run.modify(async (m) => {
      // Real waits between tries (10 and 20 seconds), so the change below lands before the last one.
      await m.mockStepError({ name: "publish report" }, new Error("Neon went away"), 1);
    });
    await start("B", people.starter, reportId);
    await run.waitForStepResult({ name: "save report" });
    await approve("B", reportId, people.approver);
    await change(sql, people[who as keyof typeof people]);
    await run.waitForStatus("complete");
    const row = await saved("B", reportId);
    expect(row).toMatchObject({ status: "refused", ended: true, approver: null });
    expect(row!.reason).toContain(reason);
  });

  it("an approval that names an admin of another company publishes nothing", async () => {
    const starter = await person("B");
    const reportId = await record("B", starter);
    await using run = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
    await start("B", starter, reportId);
    await run.waitForStepResult({ name: "save report" });
    await approve("B", reportId, await person("A", "admin"), "A");
    await run.waitForStatus("complete");
    expect(await saved("B", reportId)).toMatchObject({ status: "refused", approver: null });
  });

  it("nobody approves in time: the report expires", async () => {
    const starter = await person("B");
    const reportId = await record("B", starter);
    await using run = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
    await run.modify((m) => m.forceEventTimeout({ name: "wait for approval" }));
    await start("B", starter, reportId);
    await run.waitForStatus("complete");
    const row = await saved("B", reportId);
    expect(row).toMatchObject({ status: "expired", ended: true, approver: null });
    expect(row!.reason).toContain("within 7 days");
  });
});
