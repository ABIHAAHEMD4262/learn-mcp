import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { type Reply, addMember, call, createUser, ensureCompany, rpc, tokenFor } from "./helpers";

// Prompt 6: the three read-only sales tools, through /mcp, against your Neon dev branch.
//
// They only read. The sample data belongs to the "demo" company (db/migrations/0001 to 0004),
// so Dana joins that company in the test D1 and sees it, while Erin, in a brand-new company of
// her own, must see none of it. The expected numbers are the sample's known totals.

const DEMO_REVENUE = 19740.53;
const DEMO_ORDERS = 260;

let danaToken: string; // a member of the demo company
let erinToken: string; // in her own new company, with no sales

beforeAll(async () => {
  if (!env.CONNECTOR_DATABASE_URL) {
    throw new Error(
      "These tests need your Neon dev branch: add CONNECTOR_DATABASE_URL to .dev.vars and run npm run db:migrate first.",
    );
  }
  await ensureCompany("demo", "Demo Company");
  const dana = await createUser("Dana Demo");
  await addMember(dana.userId, "demo", "member");
  const erin = await createUser("Erin Empty");
  [danaToken, erinToken] = await Promise.all([
    tokenFor({ userId: dana.userId, orgId: "demo" }), // Dana connected to the demo company
    tokenFor(erin),
  ]);
});

function data(reply: Reply): Record<string, unknown> {
  expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
  expect(reply.result?.isError, JSON.stringify(reply.result?.content)).toBeFalsy();
  return reply.result?.structuredContent ?? {};
}

const rows = (reply: Reply) => data(reply).rows as Record<string, unknown>[];
const ask = (token: string, args: Record<string, unknown>) => call(token, "answer_business_question", args);

describe("the tool list", () => {
  it("has exactly the sales tools, the draft order tools, the admin tools and the company tools, read-only except the twelve that write", async () => {
    const tools = (await rpc(danaToken, "tools/list")).result?.tools ?? [];
    expect(tools.map((t) => t.name).sort()).toEqual([
      "add_policy_document",
      "add_to_draft",
      "answer_business_question",
      "approve_report",
      "bulk_import_orders",
      "clear_draft",
      "compare_designs",
      "create_order",
      "describe_schema",
      "find_products",
      "generate_sales_report",
      "get_company_settings",
      "get_import_status",
      "get_report_status",
      "get_sales_summary",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "list_orders",
      "list_recent_events",
      "open_order_form",
      "remove_member",
      "search_sales_policy",
      "submit_draft",
      "update_company_playbook",
      "update_company_settings",
      "view_draft",
    ]);
    const writers = new Set(["generate_sales_report", "approve_report", "add_policy_document", "bulk_import_orders", "create_order", "update_company_playbook", "update_company_settings", "invite_member", "remove_member", "add_to_draft", "clear_draft", "submit_draft"]);
    for (const tool of tools) expect(tool.annotations?.readOnlyHint, tool.name).toBe(!writers.has(tool.name));
  });

  it("never takes SQL: no tool has a free-text query argument", async () => {
    const tools = (await rpc(danaToken, "tools/list")).result?.tools ?? [];
    for (const tool of tools) {
      for (const argument of Object.keys(tool.inputSchema?.properties ?? {})) {
        expect(argument, tool.name).not.toMatch(/sql|query|statement/i);
      }
    }
  });
});

describe("describe_schema", () => {
  it("lists the five tables, with org_id in every primary key and foreign key", async () => {
    const tables = data(await call(danaToken, "describe_schema")).tables as {
      name: string;
      primaryKey: string;
      foreignKeys: string[];
    }[];
    expect(tables.map((t) => t.name)).toEqual(["categories", "customers", "products", "orders", "order_items"]);
    for (const table of tables) {
      expect(table.primaryKey, table.name).toMatch(/^PRIMARY KEY \(org_id, /);
      for (const fk of table.foreignKeys) expect(fk, table.name).toMatch(/^FOREIGN KEY \(org_id, /);
    }
    expect(tables.find((t) => t.name === "order_items")?.foreignKeys).toHaveLength(2);
  });
});

describe("answer_business_question", () => {
  it("gives the demo company's known totals", async () => {
    const [summary] = rows(await ask(danaToken, { question: "average_order_value" }));
    expect(summary).toEqual({ orders: DEMO_ORDERS, revenue: DEMO_REVENUE, average_order_value: 75.93 });
  });

  // Step 17: these three questions moved to get_sales_summary, so each question has one tool.
  const groups = async (args: Record<string, unknown>) => data(await call(danaToken, "get_sales_summary", args)).groups as Record<string, unknown>[];

  it("monthly revenue adds up to the same total, one row per month", async () => {
    const months = await groups({ groupBy: "month" });
    expect(months).toHaveLength(12);
    const total = months.reduce((sum, m) => sum + Number(m.revenue), 0);
    expect(Math.round(total * 100) / 100).toBe(DEMO_REVENUE);
  });

  it("respects the date range and the limit", async () => {
    const march = await groups({ groupBy: "month", from: "2026-03-01", to: "2026-03-31" });
    expect(march).toEqual([{ month: "2026-03", orders: 22, revenue: 1475.73 }]);
    const top = await groups({ groupBy: "product", top: 3 });
    expect(top.map((r) => r.product)).toEqual(["LED bulb (4 pack)", "Coffee beans (1 kg)", "Paper towels (12 pack)"]);
  });

  it("shows the copy kept on purpose: old sales at 4.50 after the list price rose to 4.95", async () => {
    expect(rows(await ask(danaToken, { question: "price_changes" }))).toEqual([
      {
        product: "Steel shelf bracket",
        list_price: 4.95,
        sold_at: 4.5,
        lines: 15,
        first_sold: "2026-01-17",
        last_sold: "2026-08-22",
      },
    ]);
  });

  it("answers every one of the seven questions without an error", async () => {
    const names = [
      "revenue_by_category", "revenue_by_city",
      "average_order_value", "largest_orders", "slow_movers", "inactive_customers", "price_changes",
    ];
    for (const question of names) data(await ask(danaToken, { question }));
  });

  it("leaves the questions of get_sales_summary to that tool, and names it", async () => {
    for (const question of ["monthly_revenue", "top_products", "best_customers"]) {
      const reply = await ask(danaToken, { question });
      expect(reply.result?.isError ?? Boolean(reply.error), question).toBe(true);
    }
    const tools = (await rpc(danaToken, "tools/list")).result?.tools ?? [];
    expect(tools.find((t) => t.name === "answer_business_question")?.description).toMatch(/use get_sales_summary for those/);
  });

  it("every sales answer names its currency, in words and in data", async () => {
    for (const [tool, args] of [["get_sales_summary", { groupBy: "month" }], ["list_orders", {}], ["answer_business_question", { question: "largest_orders" }]] as const) {
      const reply = await call(danaToken, tool, args);
      const currency = data(reply).currency as string;
      expect(currency, tool).toMatch(/^[A-Z]{3}$/);
      expect(reply.result?.content?.[0]?.text, tool).toContain(currency);
    }
  });

  it("refuses an unknown question, a backwards range and a bad date, with errors that say how to fix them", async () => {
    const unknown = await ask(danaToken, { question: "DROP TABLE orders" });
    expect(JSON.stringify(unknown)).toMatch(/revenue_by_category/);
    const backwards = await ask(danaToken, { question: "average_order_value", from: "2026-05-01", to: "2026-04-01" });
    expect(backwards.result?.isError).toBe(true);
    expect(backwards.result?.content?.[0]?.text).toMatch(/backwards/);
    const badDate = await ask(danaToken, { question: "average_order_value", from: "March 2026" });
    expect(JSON.stringify(badDate)).toMatch(/YYYY-MM-DD/);
  });
});

describe("compare_designs", () => {
  it("explains Lakeside Grocers' two cities in the flat sheet, and the one city in customers", async () => {
    const result = data(await call(danaToken, "compare_designs", { comparison: "customer_cities" }));
    const differences = result.differences as string[];
    expect(differences).toHaveLength(1);
    expect(differences[0]).toMatch(/Lakeside Grocers: the flat sheet says Oakland and Sacramento/);
    expect(differences[0]).toMatch(/update anomaly/);
  });

  it("finds the second spelling of Cleaning and the rows that can't be totalled", async () => {
    const differences = data(await call(danaToken, "compare_designs", { comparison: "revenue_by_category" }))
      .differences as string[];
    expect(differences.join("\n")).toMatch(/"cleaning supplies"/);
    expect(differences.join("\n")).toMatch(/5 flat rows hold several products/);
  });

  it("separates a real price change from a cell holding two products", async () => {
    const differences = data(await call(danaToken, "compare_designs", { comparison: "product_prices" }))
      .differences as string[];
    expect(differences.filter((d) => /two products in one cell/.test(d))).toHaveLength(5);
    expect(differences.join("\n")).toMatch(/Steel shelf bracket sold at 4.5 and 4.95/);
  });
});

describe("tenant isolation: another company sees none of the demo company's sales", () => {
  it("Erin gets zero orders and empty rankings", async () => {
    const [summary] = rows(await ask(erinToken, { question: "average_order_value" }));
    expect(summary).toEqual({ orders: 0, revenue: 0, average_order_value: 0 });
    for (const question of ["revenue_by_category", "largest_orders", "price_changes"]) {
      expect(rows(await ask(erinToken, { question })), question).toEqual([]);
    }
    for (const groupBy of ["month", "product", "customer"]) {
      expect(data(await call(erinToken, "get_sales_summary", { groupBy })).groups, groupBy).toEqual([]);
    }
  });

  it("Erin's comparisons are empty, and no demo customer name appears anywhere", async () => {
    for (const comparison of ["customer_cities", "revenue_by_category", "product_prices"]) {
      const reply = await call(erinToken, "compare_designs", { comparison });
      const result = data(reply);
      expect(result.flat).toEqual([]);
      expect(result.normalized).toEqual([]);
      expect(JSON.stringify(reply)).not.toContain("Lakeside");
    }
  });
});

// Step 06, prompt 4: paging through orders and summarizing them.
describe("list_orders", () => {
  const list = (token: string, args: Record<string, unknown> = {}) => call(token, "list_orders", args);

  it("pages through every demo order exactly once, newest first", async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let previous = "9999-12-31";
    do {
      const page = data(await list(danaToken, { pageSize: 50, ...(cursor ? { cursor } : {}) }));
      expect(page.matchingOrders).toBe(DEMO_ORDERS);
      expect(page.matchingRevenue).toBeCloseTo(DEMO_REVENUE, 2);
      for (const order of page.orders as { orderNumber: string; orderDate: string }[]) {
        expect(order.orderDate <= previous).toBe(true);
        previous = order.orderDate;
        seen.push(order.orderNumber);
      }
      cursor = page.nextCursor as string | null;
    } while (cursor);
    expect(seen).toHaveLength(DEMO_ORDERS);
    expect(new Set(seen).size).toBe(DEMO_ORDERS);
  });

  it("returns 20 orders by default, with a cursor for the next page", async () => {
    const page = data(await list(danaToken));
    expect(page.orders).toHaveLength(20);
    expect(typeof page.nextCursor).toBe("string");
  });

  it("filters by customer, and treats % and _ as plain text", async () => {
    const page = data(await list(danaToken, { customer: "lakeside", pageSize: 50 }));
    expect(page.matchingOrders as number).toBeGreaterThan(0);
    for (const order of page.orders as { customer: string }[]) expect(order.customer).toMatch(/lakeside/i);
    expect(data(await list(danaToken, { customer: "%" })).matchingOrders).toBe(0);
    expect(data(await list(danaToken, { product: "_" })).matchingOrders).toBe(0);
  });

  it("refuses a made-up cursor and a backwards range with clear errors", async () => {
    const bad = await list(danaToken, { cursor: "not-a-cursor" });
    expect(bad.result?.isError).toBe(true);
    const backwards = await list(danaToken, { from: "2026-12-31", to: "2026-01-01" });
    expect(backwards.result?.isError).toBe(true);
  });

  it("Erin's company sees no orders, even with Dana's cursor", async () => {
    const danaPage = data(await list(danaToken));
    const erin = data(await list(erinToken, { cursor: danaPage.nextCursor }));
    expect(erin.orders).toEqual([]);
    expect(erin.matchingOrders).toBe(0);
  });
});

describe("get_sales_summary", () => {
  const summary = (token: string, args: Record<string, unknown>) => call(token, "get_sales_summary", args);

  it("by month adds up to the demo company's totals", async () => {
    const result = data(await summary(danaToken, { groupBy: "month" }));
    const totals = result.totals as { orders: number; revenue: number };
    expect(totals.orders).toBe(DEMO_ORDERS);
    expect(totals.revenue).toBeCloseTo(DEMO_REVENUE, 2);
    const months = result.groups as { revenue: number }[];
    expect(months.reduce((sum, m) => sum + m.revenue, 0)).toBeCloseTo(DEMO_REVENUE, 1);
  });

  it("by product and by customer: the top N plus everything else equals the total", async () => {
    for (const groupBy of ["product", "customer"]) {
      const result = data(await summary(danaToken, { groupBy, top: 3 }));
      const groups = result.groups as { revenue: number }[];
      expect(groups).toHaveLength(3);
      const shown = groups.reduce((sum, g) => sum + g.revenue, 0);
      expect(shown + (result.otherRevenue as number)).toBeCloseTo(DEMO_REVENUE, 1);
    }
  });

  it("Erin's company gets zero totals and no groups", async () => {
    for (const groupBy of ["month", "product", "customer"]) {
      const result = data(await summary(erinToken, { groupBy }));
      expect(result.groups).toEqual([]);
      expect((result.totals as { orders: number }).orders).toBe(0);
    }
  });
});
