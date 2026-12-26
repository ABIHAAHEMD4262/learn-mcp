import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { saveOrder } from "../src/sales/save-order";
import { getUserState } from "../src/state";
import type { TenantContext } from "../src/tenant";
import { type Reply, addMember, asTenant, call, callAndConfirm, createUser, ensureCompany, mintToken, rpc } from "./helpers";

// Step 11, prompt 4: an order built over several calls, through /mcp, against step-16-dev.
// Two throwaway companies, A and B, sell a product with the same name at different prices. Each
// test makes its own user, because tests that share a user would share one draft.

const SUFFIX = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
const A = `zz_draft_a_${SUFFIX}`;
const B = `zz_draft_b_${SUFFIX}`;
const SHOP_A = `Shop A ${SUFFIX}`;
const SHOP_B = `Shop B ${SUFFIX}`;
const TEA = `Tea ${SUFFIX}`;
const RICE = `Rice ${SUFFIX}`;

const asOwner = (org: string, statements: [string, unknown[]?][]) => asTenant(env.MIGRATION_DATABASE_URL, org, statements);

async function orderCount(org: string): Promise<number> {
  const [[row]] = await asOwner(org, [["SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [org]]]);
  return row?.n as number;
}

beforeAll(async () => {
  if (!env.CONNECTOR_DATABASE_URL || !env.MIGRATION_DATABASE_URL) {
    throw new Error("These tests need CONNECTOR_DATABASE_URL and MIGRATION_DATABASE_URL for step-16-dev in .dev.vars.");
  }
  for (const [org, shop, teaPrice] of [[A, SHOP_A, 4.5], [B, SHOP_B, 900]] as const) {
    await asOwner(org, [[
      `WITH c AS (INSERT INTO categories (org_id, name) VALUES ($1, 'Pantry') RETURNING category_id),
            cu AS (INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, 'Karachi'))
       INSERT INTO products (org_id, name, category_id, list_price)
       SELECT $1, v.name, c.category_id, v.price FROM c, (VALUES ($4, $6::numeric), ($5, 12.25::numeric)) AS v(name, price)`,
      [org, shop, `${org}@drafts.example`, TEA, RICE, teaPrice],
    ]]);
    await ensureCompany(org, `Drafts test ${org}`);
  }
});

afterAll(async () => {
  if (!env.MIGRATION_DATABASE_URL) return;
  for (const org of [A, B]) {
    // Children before parents, because of the foreign keys.
    await asOwner(org, ["event_outbox", "order_items", "orders", "products", "customers", "categories"].map((t) => [`DELETE FROM ${t} WHERE org_id = $1`, [org]]));
  }
});

async function person(...orgs: string[]) {
  const { userId } = await createUser("Dana Draft");
  for (const org of orgs) await addMember(userId, org, "member");
  const token = (orgId: string) => mintToken({ sub: userId, org_id: orgId });
  const context = (orgId: string): TenantContext => ({ orgId, userId, role: "member", tier: "shared", requestId: "test" });
  return { userId, token, context };
}

function ok(reply: Reply): Record<string, unknown> {
  expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
  expect(reply.result?.isError, JSON.stringify(reply.result?.content)).toBeFalsy();
  return reply.result?.structuredContent ?? {};
}

function refused(reply: Reply): string {
  const text = JSON.stringify(reply.result?.content ?? reply.error);
  expect(reply.result?.isError ?? Boolean(reply.error), text).toBe(true);
  return text;
}

describe("the draft order", () => {
  it("is built over several calls, then submitted as one order and cleared", async () => {
    const token = await (await person(A)).token(A);
    const before = await orderCount(A);

    expect(ok(await call(token, "view_draft"))).toEqual({ draft: null });
    ok(await call(token, "add_to_draft", { items: [{ product: TEA, quantity: 3 }] }));
    ok(await call(token, "add_to_draft", { customer: SHOP_A, orderDate: "2026-12-01", items: [{ product: RICE, quantity: 9 }] }));
    ok(await call(token, "add_to_draft", { items: [{ product: RICE, quantity: 2 }] }));
    expect(ok(await call(token, "view_draft")).draft).toMatchObject({
      customer: SHOP_A,
      orderDate: "2026-12-01",
      lines: [{ product: TEA, quantity: 3 }, { product: RICE, quantity: 2 }],
      submitStarted: false,
    });
    expect(await orderCount(A)).toBe(before); // nothing saved yet

    expect(ok(await call(token, "submit_draft"))).toMatchObject({ customer: SHOP_A, orderDate: "2026-12-01", total: 38, alreadySaved: false });
    expect(await orderCount(A)).toBe(before + 1);
    expect(ok(await call(token, "view_draft"))).toEqual({ draft: null });
    expect(refused(await call(token, "submit_draft"))).toContain("no draft order");
    expect(await orderCount(A)).toBe(before + 1);
  });

  it("quantity 0 removes a product, and clear_draft drops everything", async () => {
    const token = await (await person(A)).token(A);
    ok(await call(token, "add_to_draft", { customer: SHOP_A, items: [{ product: TEA, quantity: 3 }, { product: RICE, quantity: 2 }] }));
    const { draft } = ok(await call(token, "add_to_draft", { items: [{ product: TEA.toUpperCase(), quantity: 0 }] }));
    expect(draft).toMatchObject({ lines: [{ product: RICE, quantity: 2 }] });
    expect(ok(await callAndConfirm(token, "clear_draft"))).toEqual({ cleared: true });
    expect(ok(await callAndConfirm(token, "clear_draft"))).toEqual({ cleared: false });
    expect(ok(await call(token, "view_draft"))).toEqual({ draft: null });
  });

  it("refuses bad changes and unfinished drafts with a clear message", async () => {
    const token = await (await person(A)).token(A);
    refused(await call(token, "add_to_draft", {}));
    refused(await call(token, "add_to_draft", { orderDate: "2999-01-01" }));
    refused(await call(token, "add_to_draft", { items: [{ product: TEA, quantity: 1.5 }] }));
    refused(await call(token, "add_to_draft", { items: [{ product: TEA, quantity: 1 }, { product: TEA.toLowerCase(), quantity: 2 }] }));
    expect(ok(await call(token, "view_draft"))).toEqual({ draft: null });
    ok(await call(token, "add_to_draft", { items: [{ product: TEA, quantity: 1 }] }));
    expect(refused(await call(token, "submit_draft"))).toContain("a customer");
  });

  it("keeps the draft, still open to changes, when a name is wrong", async () => {
    const token = await (await person(A)).token(A);
    const before = await orderCount(A);
    ok(await call(token, "add_to_draft", { customer: SHOP_A, items: [{ product: TEA, quantity: 1 }, { product: "Caviar", quantity: 1 }] }));
    expect(refused(await call(token, "submit_draft"))).toContain("Caviar");
    expect(await orderCount(A)).toBe(before);
    ok(await call(token, "add_to_draft", { items: [{ product: "Caviar", quantity: 0 }] }));
    expect(ok(await call(token, "submit_draft"))).toMatchObject({ total: 4.5 });
  });
});

describe("one draft never becomes two orders", () => {
  it("a retry after the order was saved but the draft wasn't cleared returns the same order", async () => {
    const dana = await person(A);
    const token = await dana.token(A);
    const before = await orderCount(A);
    ok(await call(token, "add_to_draft", { customer: SHOP_A, items: [{ product: TEA, quantity: 2 }] }));

    // What submit_draft does, cut off after its second move: the order is saved, the draft isn't cleared.
    const begun = await getUserState(dana.context(A)).beginSubmit();
    if (!begun.ok) throw new Error(begun.problem);
    const { order } = await saveOrder(dana.context(A), { customer: SHOP_A, items: [{ product: TEA, quantity: 2 }] }, begun.draft.draftId);

    // Until the retry the draft is frozen: a line added now would be lost.
    expect(refused(await call(token, "add_to_draft", { items: [{ product: RICE, quantity: 1 }] }))).toContain("submit_draft again");
    expect(ok(await call(token, "view_draft")).draft).toMatchObject({ submitStarted: true, lines: [{ product: TEA, quantity: 2 }] });

    expect(ok(await call(token, "submit_draft"))).toEqual({ ...order, alreadySaved: true });
    expect(await orderCount(A)).toBe(before + 1);
    expect(ok(await call(token, "view_draft"))).toEqual({ draft: null });
  });

  it("two submits at the same moment save one order", async () => {
    const token = await (await person(A)).token(A);
    const before = await orderCount(A);
    ok(await call(token, "add_to_draft", { customer: SHOP_A, items: [{ product: TEA, quantity: 2 }] }));
    const replies = await Promise.all([call(token, "submit_draft"), call(token, "submit_draft")]);
    // The slower one either gets the same order back, or finds the draft already gone.
    const numbers = replies.filter((r) => !r.result?.isError).map((r) => r.result?.structuredContent?.orderNumber);
    expect(numbers.length).toBeGreaterThan(0);
    expect(new Set(numbers).size).toBe(1);
    expect(await orderCount(A)).toBe(before + 1);
  });

  it("two saves of one draft at the same moment both get the one order", async () => {
    const dana = await person(A);
    const before = await orderCount(A);
    const draftId = crypto.randomUUID();
    const save = () => saveOrder(dana.context(A), { customer: SHOP_A, items: [{ product: TEA, quantity: 1 }] }, draftId);
    const [first, second] = await Promise.all([save(), save()]);
    expect(first.order).toEqual(second.order);
    expect([first.alreadySaved, second.alreadySaved].sort()).toEqual([false, true]);
    expect(await orderCount(A)).toBe(before + 1);
  });

  it("the next draft is a new order, even with the same contents", async () => {
    const token = await (await person(A)).token(A);
    const before = await orderCount(A);
    for (let i = 0; i < 2; i++) {
      ok(await call(token, "add_to_draft", { customer: SHOP_A, items: [{ product: TEA, quantity: 1 }] }));
      ok(await call(token, "submit_draft"));
    }
    expect(await orderCount(A)).toBe(before + 2);
  });
});

describe("drafts across companies", () => {
  it("one person in two companies has a separate draft in each, saved to that company only", async () => {
    const dana = await person(A, B);
    const inA = await dana.token(A);
    const inB = await dana.token(B);
    const before = [await orderCount(A), await orderCount(B)];
    ok(await call(inA, "add_to_draft", { customer: SHOP_A, items: [{ product: TEA, quantity: 1 }] }));
    expect(ok(await call(inB, "view_draft"))).toEqual({ draft: null });
    refused(await call(inB, "submit_draft"));
    ok(await callAndConfirm(inB, "clear_draft"));
    expect(ok(await call(inA, "view_draft")).draft).toMatchObject({ customer: SHOP_A });

    // B's draft can't use A's customer: the same error as a made-up name.
    ok(await call(inB, "add_to_draft", { customer: SHOP_A, items: [{ product: TEA, quantity: 1 }] }));
    expect(refused(await call(inB, "submit_draft"))).toContain("No customer named");
    ok(await call(inB, "add_to_draft", { customer: SHOP_B }));
    expect(ok(await call(inB, "submit_draft"))).toMatchObject({ customer: SHOP_B, total: 900 });
    expect(ok(await call(inA, "submit_draft"))).toMatchObject({ customer: SHOP_A, total: 4.5 });
    expect([await orderCount(A), await orderCount(B)]).toEqual([before[0]! + 1, before[1]! + 1]);
  });

  it("a colleague in the same company can't see or submit it", async () => {
    const dana = await (await person(A)).token(A);
    const ravi = await (await person(A)).token(A);
    ok(await call(dana, "add_to_draft", { customer: SHOP_A, items: [{ product: TEA, quantity: 1 }] }));
    expect(ok(await call(ravi, "view_draft"))).toEqual({ draft: null });
    refused(await call(ravi, "submit_draft"));
  });
});

it("the tools are annotated for what they do", async () => {
  const tools = (await rpc(await (await person(A)).token(A), "tools/list")).result?.tools ?? [];
  const hints = (name: string) => tools.find((t) => t.name === name)?.annotations;
  expect(hints("add_to_draft")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
  expect(hints("view_draft")).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true });
  expect(hints("clear_draft")).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
  expect(hints("submit_draft")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
});
