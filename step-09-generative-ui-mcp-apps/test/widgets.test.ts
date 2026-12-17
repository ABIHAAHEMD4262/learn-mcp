import { describe, expect, it } from "vitest";
import { createUser, rpc, tokenFor } from "./helpers";

// Step 09, prompt 3: the built widgets are served as MCP Apps ui:// resources. No database: the
// widget HTML is the same for every company and holds no data.

const MCP_APP_MIME = "text/html;profile=mcp-app";
const ORDERS_TABLE = "ui://stockroom/orders-table-v1.html";

type ResourceList = { result?: { resources?: { uri: string; mimeType?: string }[] } };
type ResourceRead = { result?: { contents?: { uri: string; mimeType?: string; text?: string }[] } };

type ToolList = { result?: { tools?: { name: string; _meta?: { ui?: { resourceUri?: string } } }[] } };

describe("tools linked to widgets", () => {
  it("list_orders points the host at the OrdersTable widget", async () => {
    const token = await tokenFor(await createUser("Widgets tools"));
    const reply = (await rpc(token, "tools/list")) as ToolList;
    const tool = reply.result?.tools?.find((t) => t.name === "list_orders");
    expect(tool?._meta?.ui?.resourceUri).toBe(ORDERS_TABLE);
  });
});

describe("widget resources", () => {
  it("lists the orders table as an MCP Apps resource", async () => {
    const token = await tokenFor(await createUser("Widgets list"));
    const reply = (await rpc(token, "resources/list")) as ResourceList;
    const widget = reply.result?.resources?.find((r) => r.uri === ORDERS_TABLE);
    expect(widget, JSON.stringify(reply)).toBeDefined();
    expect(widget?.mimeType).toBe(MCP_APP_MIME);
  });

  it("serves one self-contained HTML file, with no script loaded from another origin", async () => {
    const token = await tokenFor(await createUser("Widgets read"));
    const reply = (await rpc(token, "resources/read", { uri: ORDERS_TABLE })) as ResourceRead;
    const html = reply.result?.contents?.[0];
    expect(html?.mimeType).toBe(MCP_APP_MIME);
    expect(html?.text).toMatch(/^<!doctype html>/i);
    // The host's iframe blocks scripts from other origins, so everything must be inlined.
    expect(html?.text).not.toMatch(/<script[^>]+src=/i);
    expect(html?.text).not.toMatch(/<link[^>]+stylesheet/i);
  });
});
