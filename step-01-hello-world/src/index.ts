import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once, when the Worker starts. The handler keeps no request data:
// for every request it calls createServer to build a fresh McpServer.
// We pass the factory itself, never a server instance (Cloudflare handler API docs).
// `legacy` is left at its default ("stateless"), so older clients can still connect.
const handler = createMcpHandler(createServer, { route: "/mcp" });

// Wrap the handler in a fetch method instead of exporting it directly:
// Wrangler treats a function default export as a WorkerEntrypoint class.
export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
