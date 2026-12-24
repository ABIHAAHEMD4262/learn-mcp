import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { EventMessage } from "../src/events/queue";
import worker from "../src/index";
import { saveOrder } from "../src/sales/save-order";
import type { TenantContext } from "../src/tenant";
import { addMember, asTenant, createUser, ensureCompany, rpc, tokenFor } from "./helpers";

// Step 15, prompt 4: from a saved order to the app's webhook, against step-15-dev. The app is a pretend
// one: fetch is replaced for its address, so nothing outside is called. The queue is held still, and
// each test hands its messages to the consumer itself.

const SUFFIX = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
const A = { orgId: `zz_deliver_a_${SUFFIX}`, tier: "shared" as const, url: () => env.MIGRATION_DATABASE_URL };
const B = { orgId: `zz_deliver_b_${SUFFIX}`, tier: "enterprise" as const, url: () => env.ENTERPRISE_MIGRATION_DATABASE_URL };
type Company = typeof A | typeof B;
const SECRET = `whsec_${btoa("0123456789abcdef0123456789abcdef")}`;
const shop = (c: Company) => `Shop of ${c.orgId}`;

const asOwner = (c: Company, statements: [string, unknown[]?][]) => asTenant(c.url(), c.orgId, statements);
const context = (c: Company, userId: string): TenantContext => ({ orgId: c.orgId, userId, role: "admin", tier: c.tier, requestId: "test" });
const order = (c: Company) => saveOrder(context(c, "seller"), { customer: shop(c), orderDate: "2026-11-10", items: [{ product: "Ten", quantity: 1 }] });

async function person(c: Company, role: "admin" | "member" = "member") {
  const { userId } = await createUser("Event Listener");
  await addMember(userId, c.orgId, role);
  return { userId, token: await tokenFor({ userId, orgId: c.orgId }) };
}

beforeAll(async () => {
  if (!env.CONNECTOR_DATABASE_URL || !env.MIGRATION_DATABASE_URL) {
    throw new Error("These tests need CONNECTOR_DATABASE_URL and MIGRATION_DATABASE_URL for step-15-dev in .dev.vars.");
  }
  for (const c of [A, B]) {
    await ensureCompany(c.orgId, shop(c));
    await asOwner(c, [[
      `WITH g AS (INSERT INTO categories (org_id, name) VALUES ($1, 'Pantry') RETURNING category_id),
            cu AS (INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, 'Karachi'))
       INSERT INTO products (org_id, name, category_id, list_price) SELECT $1, 'Ten', category_id, 10 FROM g`,
      [c.orgId, shop(c), `${c.orgId}@events.example`],
    ]]);
  }
  await env.AUTH_DB.prepare(`INSERT INTO "tenants" ("org_id", "tier", "database_binding") VALUES (?, 'enterprise', 'HYPERDRIVE_ENTERPRISE')`).bind(B.orgId).run();
});
afterAll(async () => {
  if (!env.MIGRATION_DATABASE_URL) return;
  for (const c of [A, B]) await asOwner(c, ["event_outbox", "order_items", "orders", "products", "customers", "categories"].map((t) => [`DELETE FROM ${t} WHERE org_id = $1`, [c.orgId]]));
});

// ---- The pretend app and the held queue ----

type Received = { url: string; id: string; subscription: string; body: Record<string, any> }; // eslint-disable-line -- any: the test reads free-form JSON
let received: Received[];
let appAnswers: (r: Received) => Response;
let queued: { body: EventMessage; delaySeconds?: number | undefined }[];

beforeEach(() => {
  received = [];
  queued = [];
  appAnswers = () => new Response("ok");
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input as RequestInfo, init);
    const { hostname, searchParams } = new URL(request.url);
    if (hostname === "cloudflare-dns.com") return Response.json({ Answer: searchParams.get("type") === "A" ? [{ type: 1, data: "93.184.216.34" }] : [] });
    if (!hostname.endsWith(".pretend-app.com")) return realFetch(input as RequestInfo, init); // Neon, for the set-up
    const got = { url: request.url, id: request.headers.get("webhook-id")!, subscription: request.headers.get("X-MCP-Subscription-Id")!, body: (await request.json()) as Received["body"] };
    if (got.body.type === "verification") return hostname.startsWith("says-no") ? new Response("no", { status: 200 }) : Response.json({ challenge: got.body.challenge });
    received.push(got);
    return appAnswers(got);
  });
  vi.spyOn(env.EVENTS_QUEUE, "send").mockImplementation((async (body: EventMessage, options?: { delaySeconds?: number }) => { queued.push({ body, delaySeconds: options?.delaySeconds }); }) as unknown as typeof env.EVENTS_QUEUE.send);
  vi.spyOn(env.EVENTS_QUEUE, "sendBatch").mockImplementation((async (messages: { body: EventMessage }[]) => { queued.push(...messages.map((m) => ({ body: m.body }))); }) as unknown as typeof env.EVENTS_QUEUE.sendBatch);
});
afterEach(() => vi.restoreAllMocks());

// Hands messages to the consumer. Returns how many it wants to see again.
async function consume(bodies: EventMessage[], queue = "learn-mcp-step-15-events"): Promise<number> {
  const batch = createMessageBatch(queue, bodies.map((body, i) => ({ id: `m${i}`, timestamp: new Date(), attempts: 1, body })));
  await worker.queue(batch);
  return (await getQueueResult(batch, createExecutionContext())).retryMessages.length;
}
// Runs everything that is queued, and what that puts on the queue. Failed ones are not tried again.
async function runQueue(): Promise<number> {
  let again = 0;
  while (queued.length > 0) again += await consume(queued.splice(0).map((m) => m.body));
  return again;
}

const delivery = (host: string) => ({ mode: "webhook", url: `https://${host}.pretend-app.com/in`, secret: SECRET });
type Subscribed = { id: string; refreshBefore: string; cursor: string; truncated: boolean; deliveryStatus?: Record<string, unknown> };
async function subscribe(token: string, host: string, params: Record<string, unknown> = {}): Promise<Subscribed> {
  const reply = await rpc(token, "events/subscribe", { name: "order.created", delivery: delivery(host), ...params });
  expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
  return reply.result as unknown as Subscribed;
}
const refusal = async (token: string, params: Record<string, unknown>) =>
  (await rpc(token, "events/subscribe", { name: "order.created", delivery: delivery("x"), ...params })).error as { code: number; data?: unknown } | undefined;

describe("subscribing", () => {
  it("gives a subscription that ends within a day; asking again renews the same one", async () => {
    const { token } = await person(A);
    const first = await subscribe(token, "one", { ttlMs: null });
    expect(first.id).toMatch(/^sub_[0-9a-f]{32}$/);
    expect(Date.parse(first.refreshBefore) - Date.now()).toBeLessThanOrEqual(24 * 3600_000);
    expect(first).toMatchObject({ truncated: false });
    const again = await subscribe(token, "one", { cursor: first.cursor });
    expect(again).toMatchObject({ id: first.id, deliveryStatus: { active: true, lastError: null } });
  });

  it("refuses what it should, with the extension's codes", async () => {
    const { token } = await person(A);
    expect(await refusal(token, { name: "order.deleted" })).toMatchObject({ code: -32023 });
    expect(await refusal(token, { arguments: { orgId: B.orgId } })).toMatchObject({ code: -32602 });
    expect(await refusal(token, { delivery: { ...delivery("x"), mode: "push" } })).toMatchObject({ code: -32026 });
    expect(await refusal(token, { delivery: { ...delivery("x"), url: "https://169.254.169.254/" } })).toMatchObject({ code: -32602 });
    expect(await refusal(token, { delivery: { ...delivery("x"), secret: "whsec_short" } })).toMatchObject({ code: -32602 });
    expect(await refusal(token, { delivery: delivery("says-no") })).toMatchObject({ code: -32027, data: { reason: "challenge_failed" } });
    await order(A);
    await runQueue();
    expect(received.filter((r) => r.url.includes("says-no"))).toEqual([]);
  });

  it("counts towards the write limit", async () => {
    const { token } = await person(A);
    for (let i = 0; i < 20; i++) await rpc(token, "events/subscribe", { name: "order.created", delivery: delivery("says-no") });
    expect(await refusal(token, {})).toMatchObject({ code: -32025, data: { limit: "writes" } });
  });
});

describe("from an order to the app", () => {
  it("saving an order only queues a message; the queue does the rest, and a repeat changes nothing", async () => {
    const { token } = await person(A);
    const { id } = await subscribe(token, "happy");
    queued = [];
    const { order: saved } = await order(A);
    expect(received).toEqual([]);
    expect(queued).toEqual([{ body: { kind: "publish", tenant: { orgId: A.orgId, userId: "seller", requestId: "test" } }, delaySeconds: 6 }]);
    const publish = queued[0]!.body;

    await consume([publish, publish]); // delivered twice
    const messages = queued.splice(0).map((m) => m.body).filter((m) => m.kind === "deliver" && m.subscriptionId === id);
    expect(messages.length).toBeGreaterThanOrEqual(1);
    await consume(messages);
    await consume(messages); // delivered twice

    const mine = received.filter((r) => r.subscription === id);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.body).toMatchObject({ name: "order.created", data: { orderNumber: saved.orderNumber, customer: shop(A), total: 10, currency: "USD" }, cursor: expect.stringMatching(/^\d+$/) });
    expect(mine[0]!.id).not.toContain(mine[0]!.body.eventId);
  });

  it("the order is saved even when the queue is down, and its event goes out later", async () => {
    const { token } = await person(A);
    const { id } = await subscribe(token, "later");
    await runQueue();
    vi.spyOn(env.EVENTS_QUEUE, "send").mockRejectedValueOnce(new Error("queue down"));
    const { order: saved } = await order(A);
    expect(queued).toEqual([]);
    await subscribe(token, "later"); // the app renews its subscription
    await runQueue();
    expect(received.filter((r) => r.subscription === id).map((r) => r.body.data.orderNumber)).toEqual([saved.orderNumber]);
  });

  it("an app that fails is tried again with the same message ID; the others still get theirs", async () => {
    const { token } = await person(A);
    const bad = await subscribe(token, "bad");
    const good = await subscribe(token, "good");
    await runQueue();
    appAnswers = (r) => new Response(null, { status: r.url.includes("bad") ? 503 : 200 });
    await order(A);
    await consume(queued.splice(0).map((m) => m.body));
    const messages = queued.splice(0).map((m) => m.body).filter((m) => m.kind === "deliver" && [bad.id, good.id].includes(m.subscriptionId));
    expect(await consume(messages)).toBe(1);
    const failed = messages.find((m) => m.kind === "deliver" && m.subscriptionId === bad.id)!;
    expect((await subscribe(token, "bad")).deliveryStatus).toMatchObject({ lastError: "http_5xx", failedSince: expect.any(String) });

    appAnswers = () => new Response("ok");
    expect(await consume([failed])).toBe(0);
    const tries = received.filter((r) => r.subscription === bad.id);
    expect(tries).toHaveLength(2);
    expect(tries[0]!.id).toBe(tries[1]!.id);
    expect(received.filter((r) => r.subscription === good.id)).toHaveLength(1);
  });

  it("stops after 410, and after the dead-letter queue", async () => {
    const { token } = await person(A);
    const { id } = await subscribe(token, "gone");
    await runQueue();
    appAnswers = (r) => new Response(null, { status: r.subscription === id ? 410 : 200 });
    await order(A);
    expect(await runQueue()).toBe(0);

    appAnswers = (r) => new Response(null, { status: r.subscription === id ? 500 : 200 });
    await order(A);
    await consume(queued.splice(0).map((m) => m.body));
    const mine = queued.splice(0).map((m) => m.body).filter((m) => m.kind === "deliver" && m.subscriptionId === id);
    expect(await consume(mine)).toBe(1);
    expect(await consume(mine, "learn-mcp-step-15-events-dlq")).toBe(0);
    const before = received.length;
    await consume(mine);
    expect(received).toHaveLength(before);
  });

  it("a new subscription can ask for the events since a cursor", async () => {
    const { token } = await person(A);
    const start = (await rpc(token, "events/poll", { name: "order.created" })).result as unknown as { cursor: string };
    const numbers = [(await order(A)).order.orderNumber, (await order(A)).order.orderNumber];
    queued = [];
    const { id } = await subscribe(token, "replay", { cursor: start.cursor });
    await runQueue();
    expect(received.filter((r) => r.subscription === id).map((r) => r.body.data.orderNumber).sort()).toEqual(numbers.sort());
  });

  it("after unsubscribing nothing more is sent, and only your own can be ended", async () => {
    const [ann, bob] = [await person(A), await person(A)];
    const { id } = await subscribe(ann.token, "stop");
    const params = { name: "order.created", delivery: { url: delivery("stop").url } };
    expect((await rpc(bob.token, "events/unsubscribe", params)).error?.code).toBe(-32023);
    expect((await rpc(ann.token, "events/unsubscribe", params)).error).toBeUndefined();
    expect((await rpc(ann.token, "events/unsubscribe", params)).error?.code).toBe(-32023);
    await order(A);
    await runQueue();
    expect(received.filter((r) => r.subscription === id)).toEqual([]);
  });
});

describe("tenant isolation", () => {
  it("each company's app gets only its own company's events", async () => {
    const [inA, inB] = [await person(A), await person(B)];
    const a = await subscribe(inA.token, "company-a", { cursor: "0" });
    const b = await subscribe(inB.token, "company-b", { cursor: "0" });
    await order(A);
    await order(B);
    await runQueue();
    const customers = (id: string) => [...new Set(received.filter((r) => r.subscription === id).map((r) => r.body.data.customer))];
    expect(customers(a.id)).toEqual([shop(A)]);
    expect(customers(b.id)).toEqual([shop(B)]);
  });

  it("a message with the wrong company in its envelope sends nothing", async () => {
    const { token } = await person(A);
    const { id } = await subscribe(token, "wrong-envelope");
    await runQueue();
    await order(A);
    await consume(queued.splice(0).map((m) => m.body));
    const mine = queued.splice(0).map((m) => m.body).filter((m) => m.kind === "deliver" && m.subscriptionId === id);
    await consume(mine.map((m) => ({ ...m, tenant: { ...m.tenant, orgId: B.orgId } })));
    await consume(mine.map((m) => ({ ...m, tenant: { ...m.tenant, userId: "someone-else" } })));
    expect(received.filter((r) => r.subscription === id)).toEqual([]);
  });

  it("someone removed from the company gets no more events: only a note that it is over", async () => {
    const left = await person(A);
    const { id } = await subscribe(left.token, "left");
    await runQueue();
    await order(A);
    await consume(queued.splice(0).map((m) => m.body)); // planned while they were still a member
    await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?').bind(left.userId, A.orgId).run();
    await runQueue();
    await order(A);
    await runQueue();
    expect(received.filter((r) => r.subscription === id).map((r) => r.body)).toEqual([{ type: "terminated", error: { code: -32024, message: "Forbidden", data: { reason: "Access revoked" } } }]);
  });

  it("someone who is demoted still gets them: any member may see orders", async () => {
    const boss = await person(A, "admin");
    const { id } = await subscribe(boss.token, "demoted");
    await runQueue();
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`).bind(boss.userId, A.orgId).run();
    await order(A);
    await runQueue();
    expect(received.filter((r) => r.subscription === id)).toHaveLength(1);
  });
});
