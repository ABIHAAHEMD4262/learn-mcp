import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
// Built by `npm run build:widgets` (scripts/build-widgets.ts), which dev, build, test and deploy run
// first. If this import fails, run that script.
import orderFormHtml from "../../widgets/dist/order-form/index.html?raw";
import ordersTableHtml from "../../widgets/dist/orders-table/index.html?raw";
import salesChartHtml from "../../widgets/dist/sales-chart/index.html?raw";
import taskStatusHtml from "../../widgets/dist/task-status/index.html?raw";

// Step 09: the MCP Apps widgets, served as ui:// resources.
//
// A widget is a resource whose MIME type is text/html;profile=mcp-app (RESOURCE_MIME_TYPE): that
// type is what tells Claude or ChatGPT to render it in a sandboxed iframe instead of showing the
// source. A tool points at its widget with _meta.ui.resourceUri; the host reads the resource, shows
// it, and passes the tool's result into it.
//
// The HTML is the same for every company: it holds no data. The data arrives only in the tool
// result, which the tool reads for the caller's own company.
//
// The "-v1" in each URI is a version. Hosts may cache a widget by its URI, so a breaking change to
// a widget gets a new URI rather than an old cached copy.

export const WIDGETS = {
  ordersTable: {
    uri: "ui://stockroom/orders-table-v1.html",
    name: "Orders table",
    description: "Shown with list_orders: an interactive table of individual orders, newest first, with totals and Load more.",
    html: ordersTableHtml,
  },
  salesChart: {
    uri: "ui://stockroom/sales-chart-v1.html",
    name: "Sales chart",
    description: "Shown with get_sales_summary: a bar chart of revenue by month, product or customer, for trends and rankings.",
    html: salesChartHtml,
  },
  orderForm: {
    uri: "ui://stockroom/order-form-v1.html",
    name: "Order form",
    description: "Shown with open_order_form: a form where the user picks a customer and products and presses Create order.",
    html: orderFormHtml,
  },
  // Step 14.
  taskStatus: {
    uri: "ui://stockroom/task-status-v1.html",
    name: "Report progress",
    description: "Shown with generate_sales_report, start_sales_report and get_report_status: a sales report's progress, which updates itself, and then its numbers.",
    html: taskStatusHtml,
  },
} as const;

export type WidgetKey = keyof typeof WIDGETS;

export function registerWidgetResources(server: McpServer): void {
  for (const widget of Object.values(WIDGETS)) {
    registerAppResource(
      server,
      widget.name,
      widget.uri,
      { description: widget.description, mimeType: RESOURCE_MIME_TYPE },
      async () => ({
        contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: widget.html }],
      }),
    );
  }
}
