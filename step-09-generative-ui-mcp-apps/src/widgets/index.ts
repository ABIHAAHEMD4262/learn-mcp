import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
// Built by `npm run build:widgets` (scripts/build-widgets.ts), which dev, build, test and deploy run
// first. If this import fails, run that script.
import ordersTableHtml from "../../widgets/dist/orders-table/index.html?raw";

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
    description: "An interactive table of the company's orders, newest first.",
    html: ordersTableHtml,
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
