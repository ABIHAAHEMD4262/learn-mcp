import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { readCsv } from "../src/imports/csv";
import type { ImportMessage } from "../src/imports/message";
import worker from "../src/index";
import { addMember, asTenant, createUser, ensureCompany } from "./helpers";

// Step 12, prompt 5: the queue's consumer, against step-16-dev. The tests hand messages straight to
// the Worker's queue() handler, the way Cloudflare does, so they can deliver one twice, two at once,
// or after the person was removed. A and B are on the shared tier; C has its own database.

const SUFFIX = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
const COMPANIES = {
  A: { orgId: `zz_consume_a_${SUFFIX}`, url: () => env.MIGRATION_DATABASE_URL, price: 4.5 },
  B: { orgId: `zz_consume_b_${SUFFIX}`, url: () => env.MIGRATION_DATABASE_URL, price: 900 },
  C: { orgId: `zz_consume_c_${SUFFIX}`, url: () => env.ENTERPRISE_MIGRATION_DATABASE_URL, price: 7 },
};
type Name = keyof typeof COMPANIES;
const shop = (name: Name) => `Shop ${name} ${SUFFIX}`;
const TEA = `Tea ${SUFFIX}`;
const QUEUE = "learn-mcp-step-16-order-imports";

const asOwner = (name: Name, statements: [string, unknown[]?][]) => asTenant(COMPANIES[name].url(), COMPANIES[name].orgId, statements);

beforeAll(async () => {
  if (!env.CONNECTOR_DATABASE_URL || !env.MIGRATION_DATABASE_URL) {
    throw new Error("These tests need CONNECTOR_DATABASE_URL and MIGRATION_DATABASE_URL for step-16-dev in .dev.vars.");
  }
  for (const name of ["A", "B", "C"] as const) {
    const { orgId, price } = COMPANIES[name];
    await ensureCompany(orgId, `Consumer test ${name}`);
    await asOwner(name, [[
      `WITH c AS (INSERT INTO categories (org_id, name) VALUES ($1, 'Pantry') RETURNING category_id),
            cu AS (INSERT INTO customers (org_id, name, email, city)
                   VALUES ($1, $2, $3, 'Karachi'), ($1, 'Twin', 'one@' || $3, 'Lahore'), ($1, 'Twin', 'two@' || $3, 'Quetta'))
       INSERT INTO products (org_id, name, category_id, list_price) SELECT $1, $4, category_id, $5::numeric FROM c`,
      [orgId, shop(name), `${name.toLowerCase()}@consumer.example`, TEA, price],
    ]]);
  }
  await env.AUTH_DB.prepare(`INSERT INTO "tenants" ("org_id", "tier", "database_binding") VALUES (?, 'enterprise', 'HYPERDRIVE_ENTERPRISE')`)
    .bind(COMPANIES.C.orgId)
    .run();
});

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  if (!env.MIGRATION_DATABASE_URL) return;
  for (const name of ["A", "B", "C"] as const) {
    await asOwner(name, ["event_outbox", "import_rows", "order_items", "orders", "imports", "products", "customers", "categories"].map((t) => [`DELETE FROM ${t} WHERE org_id = $1`, [COMPANIES[name].orgId]]));
  }
});

const admin = async (name: Name) => {
  const { userId } = await createUser("Ivy Importer");
  await addMember(userId, COMPANIES[name].orgId, "admin");
  return userId;
};

// Records an import the way bulk_import_orders does, and returns its messages, `size` rows in each.
async function start(name: Name, userId: string, lines: string[], size = 50): Promise<{ importId: string; messages: ImportMessage[] }> {
  const rows = readCsv(`customer,order_date,product,quantity,unit_price\n${lines.join("\n")}`);
  const importId = crypto.randomUUID();
  const { orgId } = COMPANIES[name];
  await asOwner(name, [["INSERT INTO imports (org_id, import_id, created_by, total_rows) VALUES ($1, $2, $3, $4)", [orgId, importId, userId, rows.length]]]);
  const messages: ImportMessage[] = [];
  for (let i = 0; i < rows.length; i += size) messages.push({ tenant: { orgId, userId, requestId: "test" }, importId, rows: rows.slice(i, i + size) });
  return { importId, messages };
}

// One delivery. Returns how many messages were acknowledged and how many will come back.
async function deliver(bodies: unknown[], queue = QUEUE): Promise<{ acked: number; retried: number }> {
  const batch = createMessageBatch(queue, bodies.map((body, i) => ({ id: `m${i}`, timestamp: new Date(), attempts: 1, body })));
  const ctx = createExecutionContext();
  await worker.queue(batch);
  const result = await getQueueResult(batch, ctx);
  return { acked: result.explicitAcks.length, retried: result.retryMessages.length };
}

async function state(name: Name, importId: string) {
  const { orgId } = COMPANIES[name];
  const [[record], rows, orders] = await asOwner(name, [
    ["SELECT status, status_reason AS reason FROM imports WHERE org_id = $1 AND import_id = $2", [orgId, importId]],
    ["SELECT row_no AS row, outcome, reason FROM import_rows WHERE org_id = $1 AND import_id = $2 ORDER BY row_no", [orgId, importId]],
    [
      `SELECT o.import_row AS row, o.order_number AS number, to_char(o.order_date, 'YYYY-MM-DD') AS date, c.name AS customer, i.quantity, i.unit_price::float8 AS price
       FROM orders o JOIN customers c ON c.org_id = $1 AND c.customer_id = o.customer_id
       LEFT JOIN order_items i ON i.org_id = $1 AND i.order_id = o.order_id
       WHERE o.org_id = $1 AND o.import_id = $2 ORDER BY o.import_row`,
      [orgId, importId],
    ],
  ]);
  return { status: record?.status, reason: record?.reason, rows: rows!, orders: orders! };
}

const line = (name: Name, quantity = 1) => `${shop(name)},2025-01-02,${TEA},${quantity},`;

describe("saving rows", () => {
  it("saves the good rows with their old prices, and records why each bad one failed", async () => {
    const { importId, messages } = await start("A", await admin("A"), [
      `${shop("A").toUpperCase()},2025-01-02,${TEA},3,4.25`, // 2: the CSV's price
      `a@consumer.example,2025-01-03,${TEA.toLowerCase()},2,`, // 3: by email; no price, so the list price
      `Nobody,2025-01-02,${TEA},1,`,
      `Twin,2025-01-02,${TEA},1,`,
      `${shop("A")},2025-01-02,Caviar,1,`,
      `${shop("A")},2025-02-30,${TEA},1,`,
      `${shop("A")},2999-01-01,${TEA},1,`,
      `${shop("A")},2025-01-02,${TEA},1.5,`,
      `${shop("A")},2025-01-02,${TEA},1,$5`,
      `${shop("A")},2025-01-02`,
    ]);
    expect(await deliver(messages)).toEqual({ acked: 1, retried: 0 });
    const { status, rows, orders } = await state("A", importId);
    expect(status).toBe("finished");
    expect(orders).toMatchObject([
      { row: 2, date: "2025-01-02", customer: shop("A"), quantity: 3, price: 4.25 },
      { row: 3, date: "2025-01-03", customer: shop("A"), quantity: 2, price: 4.5 },
    ]);
    const reasons = rows.map((r) => r.reason ?? r.outcome);
    for (const [i, part] of ["saved", "saved", "No customer", "email instead", "No product", "not a date", "future", "whole number", "not a price", "more or fewer values"].entries()) {
      expect(reasons[i], `row ${i + 2}`).toContain(part);
    }
  });

  it("is finished only when its last message is done, in any order", async () => {
    const { importId, messages } = await start("A", await admin("A"), [1, 2, 3, 4, 5].map((n) => line("A", n)), 2);
    await deliver([messages[2]]);
    expect(await state("A", importId)).toMatchObject({ status: "running", orders: [{ row: 6 }] });
    await deliver([messages[1], messages[0]]);
    const { status, orders } = await state("A", importId);
    expect(status).toBe("finished");
    expect(orders.map((o) => [o.row, o.quantity])).toEqual([[2, 1], [3, 2], [4, 3], [5, 4], [6, 5]]);
    expect(new Set(orders.map((o) => o.number)).size).toBe(5);
  });
});

describe("a message can arrive more than once", () => {
  it("the same message twice, or twice in one batch, saves each order once", async () => {
    const { importId, messages } = await start("A", await admin("A"), [line("A"), "Nobody,2025-01-02,x,1,", line("A", 2), line("A", 3)], 3);
    expect(await deliver([messages[0], messages[0]])).toEqual({ acked: 2, retried: 0 });
    const before = await state("A", importId);
    expect(before.orders).toHaveLength(2);
    expect(await deliver([messages[0]])).toEqual({ acked: 1, retried: 0 });
    expect(await state("A", importId)).toEqual(before);

    await deliver([messages[1]]);
    const finished = await state("A", importId);
    expect(finished).toMatchObject({ status: "finished", orders: [{ row: 2 }, { row: 4 }, { row: 5 }] });
    await deliver(messages); // everything again, after the end
    expect(await state("A", importId)).toEqual(finished);
  });

  it("the same message at the same moment saves each order once, and the import finishes", async () => {
    const { importId, messages } = await start("A", await admin("A"), [line("A"), line("A", 2), line("A", 3), line("A", 4)], 2);
    const results = await Promise.all([deliver([messages[0]]), deliver([messages[0]]), deliver([messages[1]])]);
    // A clash over an order number may send one back to the queue; deliver whatever came back.
    if (results.some((r) => r.retried > 0)) await deliver(messages);
    const { status, orders, rows } = await state("A", importId);
    expect(status).toBe("finished");
    expect(orders.map((o) => o.row)).toEqual([2, 3, 4, 5]);
    expect(rows).toHaveLength(4);
  });

  it("the database itself refuses a second order for the same CSV row", async () => {
    const { importId, messages } = await start("A", await admin("A"), [line("A")]);
    await deliver(messages);
    const { orgId } = COMPANIES.A;
    await expect(
      asOwner("A", [[
        `INSERT INTO orders (org_id, order_number, customer_id, order_date, import_id, import_row)
         SELECT org_id, 'copy-' || order_number, customer_id, order_date, import_id, import_row FROM orders WHERE org_id = $1 AND import_id = $2`,
        [orgId, importId],
      ]]),
    ).rejects.toMatchObject({ code: "23505", constraint: "orders_import_row_key" });
  });
});

describe("the person's rights are checked again before every write", () => {
  const change = (sql: string, userId: string) => env.AUTH_DB.prepare(sql).bind(userId, COMPANIES.A.orgId).run();

  it.each([
    ["removed", 'DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?', "no longer a member"],
    ["demoted", `UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`, "no longer an admin"],
  ])("%s halfway: the rows already saved stay, and the rest are refused with a reason", async (_, sql, reason) => {
    const userId = await admin("A");
    const { importId, messages } = await start("A", userId, [line("A"), line("A", 2), line("A", 3)], 1);
    await deliver([messages[0]]);
    await change(sql, userId);
    // Not retried: the answer would be the same.
    expect(await deliver([messages[1], messages[2]])).toEqual({ acked: 2, retried: 0 });
    const after = await state("A", importId);
    expect(after).toMatchObject({ status: "refused", reason: expect.stringContaining(reason), orders: [{ row: 2 }], rows: [{ row: 2 }] });
  });

  it("a refused import stays refused, even if the person becomes an admin again", async () => {
    const userId = await admin("A");
    const { importId, messages } = await start("A", userId, [line("A"), line("A")], 1);
    await change(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`, userId);
    await deliver([messages[0]]);
    await change(`UPDATE "member" SET "role" = 'admin' WHERE "userId" = ? AND "organizationId" = ?`, userId);
    await deliver([messages[1]]);
    expect(await state("A", importId)).toMatchObject({ status: "refused", orders: [] });
  });
});

describe("across companies", () => {
  it("an import can't write into another company, whoever the envelope names", async () => {
    const both = await admin("A");
    await addMember(both, COMPANIES.B.orgId, "admin");
    const { importId, messages } = await start("A", both, [line("A")]);
    // The same import, with the envelope changed to company B, where this person is an admin too.
    const moved = { ...messages[0]!, tenant: { ...messages[0]!.tenant, orgId: COMPANIES.B.orgId } };
    expect(await deliver([moved])).toEqual({ acked: 1, retried: 0 });
    // And with another admin of A named instead of the one who started it.
    const other = { ...messages[0]!, tenant: { ...messages[0]!.tenant, userId: await admin("A") } };
    expect(await deliver([other])).toEqual({ acked: 1, retried: 0 });
    expect(await state("A", importId)).toMatchObject({ status: "running", orders: [], rows: [] });
    expect((await state("B", importId)).orders).toEqual([]);
  });

  it("another company's customer fails exactly like a made-up name", async () => {
    const { importId, messages } = await start("A", await admin("A"), [line("B"), `Nobody,2025-01-02,${TEA},1,`]);
    await deliver(messages);
    const { rows, orders } = await state("A", importId);
    expect(orders).toEqual([]);
    expect(String(rows[0]!.reason).replace(shop("B"), "X")).toBe(String(rows[1]!.reason).replace("Nobody", "X"));
  });

  it("a company with its own database gets its orders there, at its own price", async () => {
    const { importId, messages } = await start("C", await admin("C"), [line("C", 2)]);
    expect(await deliver(messages)).toEqual({ acked: 1, retried: 0 });
    expect(await state("C", importId)).toMatchObject({ status: "finished", orders: [{ customer: shop("C"), quantity: 2, price: 7 }] });
    const [[shared]] = await asTenant(env.MIGRATION_DATABASE_URL, COMPANIES.C.orgId, [["SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [COMPANIES.C.orgId]]]);
    expect(shared).toEqual({ n: 0 });
  });
});

describe("retries and the dead-letter queue", () => {
  it("a problem that can pass is retried, saves nothing meanwhile, and doesn't touch the other message", async () => {
    const userId = await admin("A");
    const bad = await start("A", userId, [line("A")]);
    const good = await start("A", userId, [line("A")]);
    const prepare = env.AUTH_DB.prepare.bind(env.AUTH_DB);
    vi.spyOn(env.AUTH_DB, "prepare").mockImplementationOnce(() => {
      throw new Error("D1 is unreachable");
    }).mockImplementation(prepare);
    expect(await deliver([bad.messages[0], good.messages[0]])).toEqual({ acked: 1, retried: 1 });
    expect(await state("A", bad.importId)).toMatchObject({ status: "running", orders: [] });
    expect(await state("A", good.importId)).toMatchObject({ status: "finished", orders: [{ row: 2 }] });
    await deliver(bad.messages);
    expect(await state("A", bad.importId)).toMatchObject({ status: "finished", orders: [{ row: 2 }] });
  });

  it("a message that makes no sense is dropped, not retried", async () => {
    expect(await deliver([{ hello: "world" }, null])).toEqual({ acked: 2, retried: 0 });
  });

  it("the dead-letter queue marks unfinished rows failed, keeps finished ones, and the import finishes", async () => {
    const { importId, messages } = await start("A", await admin("A"), [line("A"), line("A", 2), line("A", 3)], 2);
    await deliver([messages[0]]);
    // Message 0 really worked, but its acknowledgement was lost. Message 1 ran out of retries.
    expect(await deliver(messages, `${QUEUE}-dlq`)).toEqual({ acked: 2, retried: 0 });
    const { status, rows, orders } = await state("A", importId);
    expect(status).toBe("finished");
    expect(orders.map((o) => o.row)).toEqual([2, 3]);
    expect(rows.map((r) => r.outcome)).toEqual(["saved", "saved", "failed"]);
    expect(rows[2]!.reason).toContain("safe to import this row again");
    // A late copy on the main queue can't save a row already reported as failed.
    await deliver([messages[1]]);
    expect((await state("A", importId)).orders).toHaveLength(2);
  });
});
