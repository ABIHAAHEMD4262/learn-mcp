import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Reply, addMember, asTenant, call, createUser, ensureCompany, rpc, tokenFor } from "./helpers";

// Step 06, prompt 5: create_order, the first tool that writes.
//
// It runs in a throwaway company of its own (never the demo company), so the orders it creates
// can't change the demo totals the other tests expect. The owner seeds one customer and two
// products before, and removes everything for this company after.

const SUFFIX = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
const ORG = `zz_orders_${SUFFIX}`;
const CUSTOMER = `Corner Shop ${SUFFIX}`;
const EMAIL = `corner-${SUFFIX}@orders.example`;
const TEA = `Tea ${SUFFIX}`;
const RICE = `Rice ${SUFFIX}`;

// The owner, acting as this test's company, the way the seed script does.
const asOwner = (statements: [string, unknown[]?][]) => asTenant(env.MIGRATION_DATABASE_URL, ORG, statements);
let token: string;

// Rows this company has, counted by the owner acting as this company.
async function counts(): Promise<{ orders: number; lines: number }> {
  const [[row]] = await asOwner([[
    `SELECT (SELECT count(*) FROM orders WHERE org_id = $1)::int AS orders,
            (SELECT count(*) FROM order_items WHERE org_id = $1)::int AS lines`,
    [ORG],
  ]]);
  return row as { orders: number; lines: number };
}

beforeAll(async () => {
  if (!env.CONNECTOR_DATABASE_URL || !env.MIGRATION_DATABASE_URL) {
    throw new Error("These tests need CONNECTOR_DATABASE_URL and MIGRATION_DATABASE_URL for step-16-dev in .dev.vars.");
  }
  await asOwner([[
    `WITH c AS (INSERT INTO categories (org_id, name) VALUES ($1, 'Pantry') RETURNING category_id),
          cu AS (INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, 'Karachi'))
     INSERT INTO products (org_id, name, category_id, list_price)
     SELECT $1, v.name, c.category_id, v.price FROM c, (VALUES ($4, 4.50::numeric), ($5, 12.25::numeric)) AS v(name, price)`,
    [ORG, CUSTOMER, EMAIL, TEA, RICE],
  ]]);
  await ensureCompany(ORG, `Orders test ${SUFFIX}`);
  const olga = await createUser("Olga Orders");
  await addMember(olga.userId, ORG, "member");
  token = await tokenFor({ userId: olga.userId, orgId: ORG });
});

afterAll(async () => {
  if (!env.MIGRATION_DATABASE_URL) return;
  // Children before parents, because of the foreign keys.
  await asOwner(
    ["event_outbox", "order_items", "orders", "products", "customers", "categories"].map((table) => [`DELETE FROM ${table} WHERE org_id = $1`, [ORG]]),
  );
});

const create = (args: Record<string, unknown>) => call(token, "create_order", args);

function created(reply: Reply): Record<string, unknown> {
  expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
  expect(reply.result?.isError, JSON.stringify(reply.result?.content)).toBeFalsy();
  return reply.result?.structuredContent ?? {};
}

function refused(reply: Reply): string {
  // A bad call must come back as a tool error the model can read and fix, not a protocol crash.
  const text = JSON.stringify(reply.result?.content ?? reply.error);
  expect(reply.result?.isError ?? Boolean(reply.error), text).toBe(true);
  return text;
}

describe("create_order", () => {
  it("saves the order and its lines, copying each product's current price", async () => {
    const before = await counts();
    const order = created(
      await create({ customer: CUSTOMER.toUpperCase(), orderDate: "2026-12-01", items: [{ product: TEA, quantity: 3 }, { product: RICE, quantity: 2 }] }),
    );
    expect(order).toMatchObject({
      orderNumber: "SO-00001",
      orderDate: "2026-12-01",
      customer: CUSTOMER,
      total: 38,
      lines: [
        { lineNo: 1, product: TEA, quantity: 3, unitPrice: 4.5, lineTotal: 13.5 },
        { lineNo: 2, product: RICE, quantity: 2, unitPrice: 12.25, lineTotal: 24.5 },
      ],
    });
    expect(await counts()).toEqual({ orders: before.orders + 1, lines: before.lines + 2 });
  });

  it("numbers orders one after another and finds a customer by email", async () => {
    const order = created(await create({ customer: EMAIL, items: [{ product: TEA, quantity: 1 }] }));
    expect(order.orderNumber).toBe("SO-00002");
    // No date given: today, in UTC.
    expect(order.orderDate).toBe(new Date().toISOString().slice(0, 10));
  });

  it("keeps the price it copied when the product's price changes later", async () => {
    await asOwner([["UPDATE products SET list_price = 99 WHERE org_id = $1 AND name = $2", [ORG, TEA]]]);
    const page = (await call(token, "list_orders", { customer: CUSTOMER })).result?.structuredContent;
    const first = (page?.orders as { orderNumber: string; total: number }[]).find((o) => o.orderNumber === "SO-00001");
    expect(first?.total).toBe(38);
    await asOwner([["UPDATE products SET list_price = 4.50 WHERE org_id = $1 AND name = $2", [ORG, TEA]]]);
  });

  it.each([
    ["no lines", { customer: CUSTOMER, items: [] }],
    ["a zero quantity", { customer: CUSTOMER, items: [{ product: TEA, quantity: 0 }] }],
    ["a fractional quantity", { customer: CUSTOMER, items: [{ product: TEA, quantity: 1.5 }] }],
    ["a missing customer", { items: [{ product: TEA, quantity: 1 }] }],
    ["a badly written date", { customer: CUSTOMER, orderDate: "10/12/2026", items: [{ product: TEA, quantity: 1 }] }],
    ["a date in the future", { customer: CUSTOMER, orderDate: "2999-01-01", items: [{ product: TEA, quantity: 1 }] }],
    ["the same product twice", { customer: CUSTOMER, items: [{ product: TEA, quantity: 1 }, { product: TEA.toLowerCase(), quantity: 2 }] }],
    ["an unknown customer", { customer: "Nobody Ltd", items: [{ product: TEA, quantity: 1 }] }],
    ["an unknown product", { customer: CUSTOMER, items: [{ product: "Caviar", quantity: 1 }] }],
  ])("refuses %s with a clear error, and writes nothing", async (_, args) => {
    const before = await counts();
    refused(await create(args));
    expect(await counts()).toEqual(before);
  });

  it("is all or nothing: one good line and one unknown product saves neither", async () => {
    const before = await counts();
    const text = refused(await create({ customer: CUSTOMER, items: [{ product: RICE, quantity: 1 }, { product: "Caviar", quantity: 1 }] }));
    expect(text).toContain("Caviar");
    expect(await counts()).toEqual(before);
  });

  it("is marked as a write that adds, not one that deletes or can be repeated safely", async () => {
    const tools = (await rpc(token, "tools/list")).result?.tools ?? [];
    const tool = tools.find((t) => t.name === "create_order");
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  });
});

// Step 09, prompt 5: open_order_form feeds the OrderForm widget, whose button then calls
// create_order through the host, exactly the way these tests call it.
describe("open_order_form", () => {
  const open = (args: Record<string, unknown>) => call(token, "open_order_form", args);

  it("offers only this company's customers and products, and writes nothing", async () => {
    const before = await counts();
    const form = created(await open({}));
    expect(form.customers).toEqual([{ name: CUSTOMER, email: EMAIL, city: "Karachi" }]);
    expect(form.products).toEqual([
      { name: RICE, category: "Pantry", listPrice: 12.25 },
      { name: TEA, category: "Pantry", listPrice: 4.5 },
    ]);
    expect(form.truncated).toBe(false);
    expect(form.prefill).toEqual({ customerEmail: null, items: [], notFound: [] });
    expect(await counts()).toEqual(before);
  });

  it("fills in exact matches (any case) and reports names it couldn't match", async () => {
    const form = created(
      await open({ customer: CUSTOMER.toLowerCase(), items: [{ product: TEA.toUpperCase(), quantity: 4 }, { product: "Caviar", quantity: 1 }] }),
    );
    expect(form.prefill).toEqual({ customerEmail: EMAIL, items: [{ product: TEA, quantity: 4 }], notFound: ["Caviar"] });
  });

  it("is read-only, and what the widget sends to create_order (the customer's email) works", async () => {
    const tools = (await rpc(token, "tools/list")).result?.tools ?? [];
    expect(tools.find((t) => t.name === "open_order_form")?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    const form = created(await open({ customer: CUSTOMER, items: [{ product: RICE, quantity: 1 }] }));
    const prefill = form.prefill as { customerEmail: string; items: { product: string; quantity: number }[] };
    const order = created(await create({ customer: prefill.customerEmail, items: prefill.items }));
    expect(order).toMatchObject({ customer: CUSTOMER, total: 12.25 });
  });
});
