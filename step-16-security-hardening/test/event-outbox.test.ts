import { createMessageBatch } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { forTenant } from "../src/db/database";
import { recordEvents } from "../src/events/record";
import worker from "../src/index";
import { saveOrder } from "../src/sales/save-order";
import type { TenantContext } from "../src/tenant";
import { addMember, asTenant, call, createUser, ensureCompany, rpc, tokenFor } from "./helpers";

// Step 15, prompt 4: events are saved with their orders, and apps can ask for them (events/poll).
// Against step-16-dev. A is on the shared tier; B has its own database.

const SUFFIX = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
const A = { orgId: `zz_events_a_${SUFFIX}`, tier: "shared" as const, url: () => env.MIGRATION_DATABASE_URL, shop: `Shop A ${SUFFIX}` };
const B = { orgId: `zz_events_b_${SUFFIX}`, tier: "enterprise" as const, url: () => env.ENTERPRISE_MIGRATION_DATABASE_URL, shop: `Shop B ${SUFFIX}` };
type Company = typeof A | typeof B;
const TEN = `Ten ${SUFFIX}`; // costs 10, so a quantity of 6 is an order of 60

const asOwner = (c: Company, statements: [string, unknown[]?][]) => asTenant(c.url(), c.orgId, statements);
let anna: { userId: string; token: string };
let bo: { userId: string; token: string };

beforeAll(async () => {
  if (!env.CONNECTOR_DATABASE_URL || !env.MIGRATION_DATABASE_URL) {
    throw new Error("These tests need CONNECTOR_DATABASE_URL and MIGRATION_DATABASE_URL for step-16-dev in .dev.vars.");
  }
  const person = async (c: Company, name: string) => {
    await ensureCompany(c.orgId, `Events test ${name}`);
    await asOwner(c, [[
      `WITH g AS (INSERT INTO categories (org_id, name) VALUES ($1, 'Pantry') RETURNING category_id),
            cu AS (INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, 'Karachi'))
       INSERT INTO products (org_id, name, category_id, list_price) SELECT $1, $4, category_id, 10 FROM g`,
      [c.orgId, c.shop, `${c.orgId}@events.example`, TEN],
    ]]);
    const { userId } = await createUser(name);
    await addMember(userId, c.orgId, "admin");
    return { userId, token: await tokenFor({ userId, orgId: c.orgId }) };
  };
  anna = await person(A, "Anna Events");
  bo = await person(B, "Bo Events");
  await env.AUTH_DB.prepare(`INSERT INTO "tenants" ("org_id", "tier", "database_binding") VALUES (?, 'enterprise', 'HYPERDRIVE_ENTERPRISE')`).bind(B.orgId).run();
});

const clear = (c: Company, tables: string[]) => asOwner(c, tables.map((t) => [`DELETE FROM ${t} WHERE org_id = $1`, [c.orgId]]));
beforeEach(async () => {
  await clear(A, ["event_outbox", "company_playbook", "import_rows", "order_items", "orders", "imports"]);
});
afterAll(async () => {
  if (!env.MIGRATION_DATABASE_URL) return;
  for (const c of [A, B]) await clear(c, ["event_outbox", "company_playbook", "import_rows", "order_items", "orders", "imports", "products", "customers", "categories"]);
});

const context = (c: Company, userId: string): TenantContext => ({ orgId: c.orgId, userId, role: "admin", tier: c.tier, requestId: crypto.randomUUID() });
const order = (quantity: number, orderDate = "2026-11-10", c: Company = A) => ({ customer: c.shop, orderDate, items: [{ product: TEN, quantity }] });
const setTarget = (target: number | null) =>
  asOwner(A, [["INSERT INTO company_playbook (org_id, monthly_sales_target) VALUES ($1, $2) ON CONFLICT (org_id) DO UPDATE SET monthly_sales_target = $2", [A.orgId, target]]]);

async function outbox(c: Company = A) {
  const [rows] = await asOwner(c, [["SELECT event_no::int AS no, name, data, created_by FROM event_outbox WHERE org_id = $1 ORDER BY event_no", [c.orgId]]]);
  return rows as { no: number; name: string; data: Record<string, unknown>; created_by: string }[];
}
const targets = async () => (await outbox()).filter((e) => e.name === "sales.threshold_reached").map((e) => e.data);

type Poll = { events: { eventId: string; name: string; timestamp: string; data: Record<string, unknown> }[]; cursor: string; truncated: boolean; hasMore: boolean };
async function poll(token: string, params: Record<string, unknown>): Promise<Poll> {
  const reply = await rpc(token, "events/poll", { name: "order.created", ...params });
  expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
  return reply.result as unknown as Poll;
}

describe("an order and its event are saved together", () => {
  it("create_order leaves one small order.created event", async () => {
    const reply = await call(anna.token, "create_order", order(3));
    expect(reply.result?.isError, JSON.stringify(reply.result?.content)).toBeFalsy();
    const events = await outbox();
    expect(events).toMatchObject([{ no: 1, name: "order.created", created_by: anna.userId }]);
    expect(events[0]!.data).toEqual({ orderNumber: "SO-00001", customer: A.shop, total: 30, currency: "USD" });
  });

  it("an order that is refused, or rolled back at the last moment, leaves no event", async () => {
    await call(anna.token, "create_order", { ...order(1), items: [{ product: "Not a product", quantity: 1 }] });
    const tenant = context(A, anna.userId);
    await expect(
      forTenant(tenant, async (query) => {
        expect(await recordEvents(query, tenant, { orderNumbers: ["SO-1"], created: { orderNumber: "SO-1", customer: "X", total: 1 } })).toBe(1);
        throw new Error("the server stopped before COMMIT");
      }, "write"),
    ).rejects.toThrow(/before COMMIT/);
    expect(await outbox()).toEqual([]);
  });

  it("the same draft submitted twice makes one event", async () => {
    const draftId = crypto.randomUUID();
    await saveOrder(context(A, anna.userId), order(1), draftId);
    expect((await saveOrder(context(A, anna.userId), order(1), draftId)).alreadySaved).toBe(true);
    expect(await outbox()).toHaveLength(1);
  });
});

describe("the monthly target", () => {
  it("fires once, when an order takes the month to the target or above it", async () => {
    await setTarget(100);
    const save = (o: ReturnType<typeof order>) => saveOrder(context(A, anna.userId), o);
    await save(order(9));
    await save(order(50, "2026-10-31")); // another month, already over: its own event
    expect(await targets()).toEqual([{ month: "2026-10", total: 500, threshold: 100, currency: "USD" }]);
    await save(order(1, "2026-11-30")); // exactly 100
    await save(order(4));
    expect((await targets())[1]).toEqual({ month: "2026-11", total: 100, threshold: 100, currency: "USD" });
    expect(await targets()).toHaveLength(2);
  });

  it("a higher target can fire again; going back to an old one doesn't", async () => {
    const tenant = context(A, anna.userId);
    await setTarget(20);
    await saveOrder(tenant, order(3)); // 30
    await setTarget(50);
    await saveOrder(tenant, order(3)); // 60
    expect((await targets()).map((t) => t.threshold)).toEqual([20, 50]);
  });

  it("without a target nothing fires", async () => {
    await saveOrder(context(A, anna.userId), order(999));
    await setTarget(null);
    await saveOrder(context(A, anna.userId), order(999));
    expect(await targets()).toEqual([]);
  });

  it("two orders at the same moment: one target event, and every event has its own number", async () => {
    await setTarget(100);
    await Promise.all([saveOrder(context(A, anna.userId), order(6)), saveOrder(context(A, anna.userId), order(6))]);
    expect(await targets()).toEqual([{ month: "2026-11", total: 120, threshold: 100, currency: "USD" }]);
    expect((await outbox()).map((e) => e.no)).toEqual([1, 2, 3]);
  });

  it("an import can reach the target, but its rows send no order.created", async () => {
    await setTarget(100);
    const importId = crypto.randomUUID();
    await asOwner(A, [["INSERT INTO imports (org_id, import_id, created_by, total_rows) VALUES ($1, $2, $3, 2)", [A.orgId, importId, anna.userId]]]);
    const cells = { customer: A.shop, order_date: "2026-11-05", product: TEN, quantity: "6", unit_price: "" };
    const body = { tenant: { orgId: A.orgId, userId: anna.userId, requestId: "test" }, importId, rows: [{ row: 2, cells }, { row: 3, cells }] };
    const message = { id: "m1", timestamp: new Date(), attempts: 1, body };
    await worker.queue(createMessageBatch("learn-mcp-step-16-order-imports", [message]));
    await worker.queue(createMessageBatch("learn-mcp-step-16-order-imports", [message])); // delivered twice
    expect((await outbox()).map((e) => [e.name, e.data.total])).toEqual([["sales.threshold_reached", 120]]);
  });
});

describe("events/list and events/poll", () => {
  it("the server says it supports Events, and lists both", async () => {
    const discover = (await rpc(anna.token, "server/discover")).result as unknown as { capabilities: { extensions: object } };
    expect(discover.capabilities.extensions).toHaveProperty(["io.modelcontextprotocol/events"]);
    const list = (await rpc(anna.token, "events/list")).result as unknown as { events: { name: string; delivery: string[] }[] };
    expect(list.events.map((e) => [e.name, e.delivery])).toEqual([["order.created", ["poll", "webhook"]], ["sales.threshold_reached", ["poll", "webhook"]]]);
  });

  it("starts from now, then gives each event once, in order, in pages", async () => {
    await saveOrder(context(A, anna.userId), order(1)); // before the app started to listen
    const start = await poll(anna.token, { cursor: null });
    expect(start).toMatchObject({ events: [], truncated: false, hasMore: false });

    for (const quantity of [2, 3, 4]) await saveOrder(context(A, anna.userId), order(quantity));
    const first = await poll(anna.token, { cursor: start.cursor, maxEvents: 2 });
    expect(first.hasMore).toBe(true);
    const second = await poll(anna.token, { cursor: first.cursor, maxEvents: 2 });
    expect([...first.events, ...second.events].map((e) => e.data.total)).toEqual([20, 30, 40]);
    expect(await poll(anna.token, { cursor: second.cursor })).toMatchObject({ events: [], cursor: second.cursor, hasMore: false });

    // Asking again with an old cursor gives the same event IDs, so an app can see that it is a copy.
    const again = await poll(anna.token, { cursor: start.cursor });
    expect(again.events.map((e) => e.eventId).slice(0, 2)).toEqual(first.events.map((e) => e.eventId));
  });

  it("leaves out events that are too old, and says so", async () => {
    await saveOrder(context(A, anna.userId), order(1));
    await asOwner(A, [["UPDATE event_outbox SET occurred_at = now() - interval '1 hour' WHERE org_id = $1", [A.orgId]]]);
    await saveOrder(context(A, anna.userId), order(2));
    const page = await poll(anna.token, { cursor: "0", maxAgeMs: 600_000 });
    expect(page.events.map((e) => e.data.total)).toEqual([20]);
    expect(page.truncated).toBe(true);
    expect((await poll(anna.token, { cursor: "0" })).events).toHaveLength(2);
  });

  it("a cursor from the future starts again from now, and says so", async () => {
    expect(await poll(anna.token, { cursor: "999" })).toMatchObject({ events: [], cursor: "0", truncated: true });
  });

  it("refuses an unknown event, a made-up cursor, and a company in the arguments", async () => {
    expect((await rpc(anna.token, "events/poll", { name: "order.deleted" })).error?.code).toBe(-32023);
    expect((await rpc(anna.token, "events/poll", { name: "order.created", cursor: "1; DROP" })).error?.code).toBe(-32602);
    expect((await rpc(anna.token, "events/poll", { name: "order.created", arguments: { orgId: B.orgId } })).error?.code).toBe(-32602);
  });
});

describe("list_recent_events, for apps without the extension", () => {
  type Recent = { events: { eventId: string; name: string; data: Record<string, unknown> }[]; cursor: string; hasMore: boolean };
  const recent = async (args: object = {}) => {
    const reply = await call(anna.token, "list_recent_events", args as Record<string, unknown>);
    expect(reply.result?.isError, JSON.stringify(reply)).toBeFalsy();
    return { ...(reply.result!.structuredContent as unknown as Recent), text: reply.result!.content![0]!.text };
  };

  it("shows the latest first, then only what is new, with the same IDs as events/poll", async () => {
    expect((await recent()).text).toBe("No events yet in this company.");
    await setTarget(30);
    for (const quantity of [1, 2]) await saveOrder(context(A, anna.userId), order(quantity)); // the second reaches 30
    const first = await recent();
    expect(first.events.map((e) => e.name)).toEqual(["sales.threshold_reached", "order.created", "order.created"]);
    expect(first.text).toContain("sales for 2026-11 reached the target of 30.00 USD, with 30.00");
    expect((await recent({ event: "order.created", limit: 1 })).events.map((e) => e.data.total)).toEqual([20]);
    const polled = await poll(anna.token, { cursor: "0" });
    expect(polled.events.map((e) => e.eventId)).toEqual(first.events.slice(1).map((e) => e.eventId).reverse());

    expect((await recent({ after: first.cursor })).text).toBe("Nothing new since then.");
    for (const quantity of [4, 5]) await saveOrder(context(A, anna.userId), order(quantity));
    const page = await recent({ after: first.cursor, limit: 1 });
    expect(page).toMatchObject({ hasMore: true, events: [{ data: { total: 40 } }] });
    expect(await recent({ after: page.cursor, limit: 1 })).toMatchObject({ hasMore: false, events: [{ data: { total: 50 } }] });
  });
});

describe("one company never sees another's events", () => {
  it("each company polls only its own, whatever the cursor", async () => {
    await saveOrder(context(A, anna.userId), order(1));
    await saveOrder(context(B, bo.userId), order(7, "2026-11-10", B));
    const seenByA = await poll(anna.token, { cursor: "0" });
    const seenByB = await poll(bo.token, { cursor: "0" });
    expect(seenByA.events.map((e) => e.data.customer)).toEqual([A.shop]);
    expect(seenByB.events.map((e) => e.data.customer)).toEqual([B.shop]);
  });

  it("the server's database role can't change or delete an event, or write one for another company", async () => {
    await saveOrder(context(A, anna.userId), order(1));
    const attempt = (sql: string, params: unknown[]) =>
      asTenant(env.CONNECTOR_DATABASE_URL, A.orgId, [[sql, params]]).then(() => "allowed", (e: { code?: string }) => e.code);
    expect(await attempt("UPDATE event_outbox SET data = '{}' WHERE org_id = $1", [A.orgId])).toBe("42501");
    expect(await attempt("DELETE FROM event_outbox WHERE org_id = $1", [A.orgId])).toBe("42501");
    const insert = "INSERT INTO event_outbox (org_id, event_no, event_id, name, data, created_by, request_id) VALUES ($1, 99, gen_random_uuid(), 'order.created', '{}', 'x', 'x')";
    expect(await attempt(insert, [B.orgId])).toBe("42501");
    expect(await attempt(insert, [A.orgId])).toBe("allowed"); // the check itself works
  });
});
