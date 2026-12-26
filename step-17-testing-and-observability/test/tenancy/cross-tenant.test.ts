import { env, exports } from "cloudflare:workers";
import { neon } from "@neondatabase/serverless";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { settingsKey } from "../../src/company/settings";
import { forTenant } from "../../src/db/database";
import { encodeCursor } from "../../src/sales/orders";
import { tenantKey } from "../../src/tenant";
import { type Reply, asTenant, call, callAndConfirm, mintToken, rpc } from "../helpers";
import { A, B, type People, contextFor, customer, product, setUp, tearDown } from "./fixtures";

// Step 07, prompt 7: the cross-tenant suite (book lessons 18.13 and 19.12).
//
// Company A is on the shared tier, company B on the dedicated (enterprise) tier. Acting as one, each
// test tries to reach the other: through every tool, with guessed IDs, names and cursors, through
// resources and prompts, through KV keys, with a query that has no WHERE at all, by naming a
// company the user doesn't belong to, and after being removed. Every attempt must fail. The
// dedicated database also holds the demo company's sample rows, so B's tests prove row-level
// security still works inside a dedicated database, not only that the databases are apart.

const DEMO_MARK = "Lakeside Grocers"; // a demo customer, in both databases

// Every tool, with the arguments worth calling as a read. Writes have their own tests below.
// If a tool is added and not listed here, the first test fails, so no tool can skip this suite.
const TOOL_CASES: Record<string, Record<string, unknown>[]> = {
  describe_schema: [{}],
  list_recent_events: [{}, { event: "order.created", limit: 50 }, { after: "0", limit: 50 }],
  answer_business_question: ["monthly_revenue", "best_customers", "top_products", "largest_orders", "revenue_by_city"].map((question) => ({ question, limit: 20 })),
  compare_designs: ["customer_cities", "revenue_by_category", "product_prices"].map((comparison) => ({ comparison })),
  list_orders: [{}, { pageSize: 50 }, { customer: "zz" }, { product: "zz" }],
  get_sales_summary: ["month", "product", "customer"].map((groupBy) => ({ groupBy, top: 25 })),
  list_company_members: [{}],
  list_my_companies: [{}],
  get_company_settings: [{}],
  create_order: [],
  // Step 11: the draft order. The cross-company cases for its writes are in test/draft-order.test.ts.
  view_draft: [{}],
  add_to_draft: [],
  clear_draft: [],
  submit_draft: [],
  // Step 12: writes (admin only). Its cross-company cases are in test/bulk-import.test.ts.
  bulk_import_orders: [],
  // Read-only. Imports of other people and companies are in test/import-status.test.ts.
  get_import_status: [{}],
  // Step 13: writes. Its cross-company cases, and other companies' reports, are in test/report-tools.test.ts.
  start_sales_report: [],
  // Step 14: writes. Its cross-company cases are in test/report-tasks.test.ts.
  generate_sales_report: [],
  approve_report: [],
  get_report_status: [{}],
  update_company_settings: [],
  // Step 10: writes (admin only). Its cross-company cases are in test/tenancy/skills.test.ts.
  update_company_playbook: [],
  invite_member: [],
  remove_member: [],
  // Step 08: search by meaning. test/search.test.ts has the fixtures that prove each company finds
  // only its own rules and products.
  search_sales_policy: [{ question: "How much discount can a new customer get?" }],
  find_products: [{ need: "spray for wiping tables" }],
  // Writes (admin only): its cross-company cases are in test/add-policy-document.test.ts.
  add_policy_document: [],
  // Step 09: the order form's lists of customers and products (read-only). The names here are
  // made up: a name the form can't match is echoed back in notFound, so a real demo name would
  // show up in the reply without anything having leaked.
  open_order_form: [{}, { customer: "zz nobody", items: [{ product: "zz", quantity: 1 }] }],
};

// The tables that hold company rows (the same list in both databases).
const COMPANY_TABLES = [
  "public.categories", "public.customers", "public.products", "public.orders", "public.order_items",
  "public.company_settings", "public.company_playbook", "public.imports", "public.import_rows", "public.reports", "public.event_outbox", "staging.flat_sales", "staging.sales_1nf", "staging.orders_2nf", "staging.order_lines_2nf",
];

let people: People;
beforeAll(async () => {
  people = await setUp();
});
afterAll(tearDown);

function ok(reply: Reply, label: string): string {
  expect(reply.error, `${label}: ${JSON.stringify(reply.error)}`).toBeUndefined();
  expect(reply.result?.isError, `${label}: ${JSON.stringify(reply.result?.content)}`).toBeFalsy();
  return JSON.stringify(reply.result);
}

function refused(reply: Reply, label: string): string {
  const text = JSON.stringify(reply.result?.content ?? reply.error);
  expect(reply.result?.isError ?? Boolean(reply.error), `${label}: ${text}`).toBe(true);
  return text;
}

// One JSON-RPC request to /mcp, whatever the answer: its HTTP status and body. (rpc in helpers
// fails the test on anything but 200, and these tests expect refusals.)
async function raw(token: string, method: string, params: Record<string, unknown>): Promise<{ status: number; body: string }> {
  const response = await exports.default.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": method,
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
          },
        },
      }),
    }),
  );
  return { status: response.status, body: await response.text() };
}

const statusFor = async (token: string) => (await raw(token, "tools/list", {})).status;

describe("every tool is covered", () => {
  it("TOOL_CASES lists exactly the tools the server offers", async () => {
    const tools = (await rpc(people.ada.token, "tools/list")).result?.tools ?? [];
    expect(tools.map((t) => t.name).sort(), "A tool is missing from TOOL_CASES in test/tenancy/").toEqual(Object.keys(TOOL_CASES).sort());
  });
});

describe("through every tool", () => {
  it("A (shared tier) never sees B's rows, with any tool or argument", async () => {
    for (const [tool, cases] of Object.entries(TOOL_CASES)) {
      for (const args of cases) {
        const text = ok(await call(people.ada.token, tool, args), `${tool} ${JSON.stringify(args)} as A`);
        expect(text, `${tool} as A`).not.toContain(B.mark);
        expect(text, `${tool} as A`).not.toContain(B.mark.toLowerCase());
        expect(text, `${tool} as A`).not.toContain(people.ben.email);
      }
    }
    // And A's own data is really there, so the checks above don't pass on empty answers.
    expect(ok(await call(people.ada.token, "list_orders", {}), "list_orders as A")).toContain(customer(A));
  }, 180_000);

  it("B (dedicated tier) never sees A's rows, nor the demo rows that share its database", async () => {
    for (const [tool, cases] of Object.entries(TOOL_CASES)) {
      for (const args of cases) {
        const text = ok(await call(people.ben.token, tool, args), `${tool} ${JSON.stringify(args)} as B`);
        expect(text, `${tool} as B`).not.toContain(A.mark);
        expect(text, `${tool} as B`).not.toContain(A.mark.toLowerCase());
        expect(text, `${tool} as B`).not.toContain(people.ada.email);
        expect(text, `${tool} as B`).not.toContain(DEMO_MARK);
      }
    }
    expect(ok(await call(people.ben.token, "list_orders", {}), "list_orders as B")).toContain(customer(B));
  }, 180_000);

  it("Cara, a member of both, sees only the company her token was made for", async () => {
    const inA = ok(await call(people.cara.tokenA, "list_orders", {}), "Cara in A");
    expect(inA).toContain(customer(A));
    expect(inA).not.toContain(B.mark);
    const inB = ok(await call(people.cara.tokenB, "list_orders", {}), "Cara in B");
    expect(inB).toContain(customer(B));
    expect(inB).not.toContain(A.mark);
  });
});

describe("guessed IDs, names and cursors", () => {
  const orderCount = async (c: typeof A) =>
    Number((await asTenant(c.ownerUrl(), c.orgId, [["SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [c.orgId]]], { write: false }))[0][0]!.n);

  it("A can't order for B's customer or product: the same error as a made-up name, and B is unchanged", async () => {
    const before = await orderCount(B);
    const real = refused(await call(people.ada.token, "create_order", { customer: customer(B), items: [{ product: product(B), quantity: 1 }] }), "B's names");
    const made = refused(await call(people.ada.token, "create_order", { customer: `${B.mark} nobody`, items: [{ product: product(B), quantity: 1 }] }), "made-up");
    expect(real.replaceAll(B.mark, "X").replace(/customer|nobody/g, "")).toBe(made.replaceAll(B.mark, "X").replace(/customer|nobody/g, ""));
    expect(await orderCount(B)).toBe(before);
  });

  it("B can't order for A's customer or the demo company's", async () => {
    refused(await call(people.ben.token, "create_order", { customer: customer(A), items: [{ product: product(A), quantity: 1 }] }), "A's names");
    refused(await call(people.ben.token, "create_order", { customer: DEMO_MARK, items: [{ product: product(B), quantity: 1 }] }), "demo's names");
  });

  it("filtering by the other company's customer or product name finds nothing", async () => {
    const byName = JSON.parse(ok(await call(people.ada.token, "list_orders", { customer: customer(B) }), "A filters by B")) as { structuredContent: { orders: unknown[] } };
    expect(byName.structuredContent.orders).toEqual([]);
    const byProduct = JSON.parse(ok(await call(people.ben.token, "list_orders", { product: product(A) }), "B filters by A")) as { structuredContent: { orders: unknown[] } };
    expect(byProduct.structuredContent.orders).toEqual([]);
  });

  it("a cursor made from the other company's order ID returns only the caller's own orders", async () => {
    const [[bOrder]] = await asTenant(B.ownerUrl(), B.orgId, [["SELECT order_id::text AS id FROM orders WHERE org_id = $1", [B.orgId]]], { write: false });
    const [[demoOrder]] = await asTenant(B.ownerUrl(), "demo", [["SELECT max(order_id)::text AS id FROM orders WHERE org_id = 'demo'"]], { write: false });
    for (const [token, id, other] of [
      [people.ada.token, String(bOrder!.id), B.mark],
      [people.ben.token, String(Number(demoOrder!.id) + 1), DEMO_MARK],
    ] as const) {
      const cursor = encodeCursor({ order_date: "2099-12-31", order_id: id } as never);
      const text = ok(await call(token, "list_orders", { cursor }), "guessed cursor");
      expect(text).not.toContain(other);
    }
  });
});

describe("resources and prompts", () => {
  // This server has no resources or prompts since step 05, so the methods themselves are refused.
  // These tests make sure a guessed URI or prompt name never turns up data, and keep checking if a
  // later step adds resources or prompts.
  it("lists nothing that names the other company", async () => {
    for (const method of ["resources/list", "resources/templates/list", "prompts/list"]) {
      const { status, body } = await raw(people.ada.token, method, {});
      expect([200, 404], method).toContain(status);
      expect(body, method).not.toContain(B.orgId);
      expect(body, method).not.toContain(B.mark);
    }
  });

  it("guessed resource URIs and prompt names give an error and no data", async () => {
    for (const uri of [`orders://${B.orgId}/1`, `org:${B.orgId}:settings`, `note://${B.orgId}/x`]) {
      const { body } = await raw(people.ada.token, "resources/read", { uri });
      expect(body, uri).toContain('"error"');
      expect(body, uri).not.toContain('"result"');
      expect(body, uri).not.toContain(B.mark);
    }
    const { body } = await raw(people.ada.token, "prompts/get", { name: "summarize_notes", arguments: { org_id: B.orgId } });
    expect(body).toContain('"error"');
    expect(body).not.toContain(B.mark);
  });
});

describe("KV keys", () => {
  it("each company reads only its own settings, cached under its own key", async () => {
    expect(JSON.parse(ok(await call(people.ada.token, "get_company_settings"), "A")).structuredContent).toMatchObject({ currency: "GBP", salesThreshold: 111 });
    expect(JSON.parse(ok(await call(people.ben.token, "get_company_settings"), "B")).structuredContent).toMatchObject({ currency: "JPY", salesThreshold: 222 });
    expect(await env.CONFIG.get(`org:${A.orgId}:settings`, "json")).toMatchObject({ currency: "GBP" });
    expect(await env.CONFIG.get(`org:${B.orgId}:settings`, "json")).toMatchObject({ currency: "JPY" });
  });

  it("a value planted under an unscoped key, or another company's key, never reaches A", async () => {
    const planted = JSON.stringify({ currency: "XXX", fiscalYearStartMonth: 1, salesThreshold: 0, updatedAt: null });
    await env.CONFIG.put("settings", planted);
    await env.CONFIG.put(`org:${B.orgId}:settings`, planted);
    await env.CONFIG.delete(settingsKey(A));
    expect(JSON.parse(ok(await call(people.ada.token, "get_company_settings"), "A")).structuredContent).toMatchObject({ currency: "GBP" });
    await env.CONFIG.delete("settings");
    await env.CONFIG.delete(`org:${B.orgId}:settings`);
  });

  it("no key built for A can be made to reach B's entry", () => {
    const ctxA = contextFor(A, people.ada.userId);
    expect(tenantKey(ctxA, "settings")).not.toBe(tenantKey(contextFor(B, people.ben.userId), "settings"));
    expect(() => tenantKey(ctxA, `x:org:${B.orgId}:settings`)).toThrow();
    expect(() => tenantKey({ orgId: `${A.orgId}:org:${B.orgId}` }, "settings")).toThrow();
  });
});

describe("a query with its WHERE clause removed: row-level security still blocks it", () => {
  // The planted bug: no `WHERE org_id = $1`. forTenant still sets the company for the transaction,
  // so the policies decide which rows exist. Every row it can see must be the caller's. (The
  // fixtures seed the five business tables, the settings and the flat sheet, so those must also
  // show the caller's own rows; the 1NF and 2NF staging copies hold only demo rows.)
  const SEEDED = new Set(["public.categories", "public.customers", "public.products", "public.orders", "public.order_items", "public.company_settings", "public.company_playbook", "public.imports", "public.import_rows", "public.reports", "public.event_outbox", "staging.flat_sales"]);

  it.each(COMPANY_TABLES)("%s: A, through forTenant, sees only A", async (table) => {
    const orgs = (await forTenant(contextFor(A, people.ada.userId), (q) => q<{ org_id: string }>(`SELECT DISTINCT org_id FROM ${table}`, []))).map((r) => r.org_id);
    expect(orgs).toEqual(SEEDED.has(table) ? [A.orgId] : []);
  });

  it.each(COMPANY_TABLES)("%s: B, routed to its own database, sees only B (not the demo rows there)", async (table) => {
    const orgs = (await forTenant(contextFor(B, people.ben.userId), (q) => q<{ org_id: string }>(`SELECT DISTINCT org_id FROM ${table}`, []))).map((r) => r.org_id);
    expect(orgs).toEqual(SEEDED.has(table) ? [B.orgId] : []);
  });

  it("control: without row-level security (the owner, who bypasses it on Neon) each database holds more than one company", async () => {
    // So the two tests above would fail if the policies were missing: they don't pass on a database
    // that only ever had one company in it.
    for (const url of [A.ownerUrl(), B.ownerUrl()]) {
      const rows = await neon(url).query("SELECT count(DISTINCT org_id)::int AS n FROM orders");
      expect(Number((rows[0] as { n: number }).n)).toBeGreaterThan(1);
    }
  });
});

describe("switching company, and access after removal", () => {
  it("a token naming a company the user doesn't belong to gets 403 and no data", async () => {
    expect(await statusFor(await mintToken({ sub: people.ada.userId, org_id: B.orgId }))).toBe(403);
    expect(await statusFor(await mintToken({ sub: people.ben.userId, org_id: A.orgId }))).toBe(403);
  });

  it("A's admin can't change B's settings or remove B's people", async () => {
    ok(await callAndConfirm(people.ada.token, "update_company_settings", { currency: "EUR" }), "A changes its own");
    expect(JSON.parse(ok(await call(people.ben.token, "get_company_settings"), "B")).structuredContent).toMatchObject({ currency: "JPY" });
    expect(refused(await callAndConfirm(people.ada.token, "remove_member", { email: people.ben.email }), "remove Ben")).toMatch(/No one with the email/);
    expect(await statusFor(people.ben.token)).toBe(200);
  });

  it("after B removes Cara, her B token gets 403 at once, and her A token still works", async () => {
    expect(await statusFor(people.cara.tokenB)).toBe(200);
    ok(await callAndConfirm(people.ben.token, "remove_member", { email: people.cara.email }), "Ben removes Cara");
    expect(await statusFor(people.cara.tokenB)).toBe(403);
    expect(await statusFor(people.cara.tokenA)).toBe(200);
    expect(ok(await call(people.cara.tokenA, "list_orders", {}), "Cara in A")).not.toContain(B.mark);
  });
});
