import { describe, expect, it } from "vitest";
import { createUser, rpc, tokenFor } from "./helpers";

// Step 09, prompts 3 to 5: the built widgets are served as MCP Apps ui:// resources, and each tool
// points the host at its widget. No database: the widget HTML is the same for every company and
// holds no data.

const MCP_APP_MIME = "text/html;profile=mcp-app";

// Each widget, and the tool whose result it shows.
const WIDGETS = [
  { uri: "ui://stockroom/orders-table-v1.html", tool: "list_orders" },
  { uri: "ui://stockroom/sales-chart-v1.html", tool: "get_sales_summary" },
  { uri: "ui://stockroom/order-form-v1.html", tool: "open_order_form" },
];

type ResourceList = { result?: { resources?: { uri: string; mimeType?: string }[] } };
type ResourceRead = { result?: { contents?: { uri: string; mimeType?: string; text?: string }[] } };

type ToolList = { result?: { tools?: { name: string; _meta?: { ui?: { resourceUri?: string } } }[] } };

// Step 14: one widget for three tools. It isn't a choice between views, so it is not in the
// "steer the model" tests below.
const TASK_STATUS = "ui://stockroom/task-status-v1.html";

describe("tools linked to widgets", () => {
  it.each(["generate_sales_report", "start_sales_report", "get_report_status"])("%s shows the report's progress", async (tool) => {
    const token = await tokenFor(await createUser("Widgets progress"));
    const reply = (await rpc(token, "tools/list")) as ToolList;
    expect(reply.result?.tools?.find((t) => t.name === tool)?._meta?.ui?.resourceUri).toBe(TASK_STATUS);
  });

  it.each(WIDGETS)("$tool points the host at $uri", async ({ uri, tool }) => {
    const token = await tokenFor(await createUser("Widgets tools"));
    const reply = (await rpc(token, "tools/list")) as ToolList;
    const found = reply.result?.tools?.find((t) => t.name === tool);
    expect(found?._meta?.ui?.resourceUri).toBe(uri);
  });

  it("create_order has no widget of its own: the order form calls it", async () => {
    const token = await tokenFor(await createUser("Widgets create"));
    const reply = (await rpc(token, "tools/list")) as ToolList;
    expect(reply.result?.tools?.find((t) => t.name === "create_order")?._meta?.ui).toBeUndefined();
  });
});

describe("widget resources", () => {
  it("lists every widget as an MCP Apps resource", async () => {
    const token = await tokenFor(await createUser("Widgets list"));
    const reply = (await rpc(token, "resources/list")) as ResourceList;
    for (const uri of [...WIDGETS.map((w) => w.uri), TASK_STATUS]) {
      const widget = reply.result?.resources?.find((r) => r.uri === uri);
      expect(widget, `${uri}: ${JSON.stringify(reply)}`).toBeDefined();
      expect(widget?.mimeType).toBe(MCP_APP_MIME);
    }
  });

  it.each([...WIDGETS, { uri: TASK_STATUS }])("serves $uri as one self-contained HTML file, with no script loaded from another origin", async ({ uri }) => {
    const token = await tokenFor(await createUser("Widgets read"));
    const reply = (await rpc(token, "resources/read", { uri })) as ResourceRead;
    const html = reply.result?.contents?.[0];
    expect(html?.mimeType).toBe(MCP_APP_MIME);
    expect(html?.text).toMatch(/^<!doctype html>/i);
    // The host's iframe blocks scripts from other origins, so everything must be inlined.
    expect(html?.text).not.toMatch(/<script[^>]+src=/i);
    expect(html?.text).not.toMatch(/<link[^>]+stylesheet/i);
  });
});

// Step 09, prompt 6: the model picks the table, chart or form from the tool descriptions alone,
// so each widget tool's description must point to the other two for what it isn't for.
describe("tool descriptions steer the model to the right widget", () => {
  type Described = { result?: { tools?: { name: string; description?: string }[] } };

  it.each(WIDGETS)("$tool names the other widget tools", async ({ tool }) => {
    const token = await tokenFor(await createUser("Widgets descriptions"));
    const tools = ((await rpc(token, "tools/list")) as Described).result?.tools ?? [];
    const description = tools.find((t) => t.name === tool)?.description ?? "";
    for (const other of WIDGETS.filter((w) => w.tool !== tool)) expect(description).toContain(other.tool);
  });

  it("create_order sends unsure requests to the order form", async () => {
    const token = await tokenFor(await createUser("Widgets create description"));
    const tools = ((await rpc(token, "tools/list")) as Described).result?.tools ?? [];
    expect(tools.find((t) => t.name === "create_order")?.description).toContain("open_order_form");
  });
});
