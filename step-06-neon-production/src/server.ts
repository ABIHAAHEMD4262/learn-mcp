import { McpServer, type McpRequestContext } from "@modelcontextprotocol/server";
import { callerFromAuthInfo } from "./auth/identity";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListOrders } from "./tools/list-orders";

// The factory: called once per request, so each request gets its own server and nothing from
// one request can leak into another. The sales data lives in Neon Postgres, not here.
//
// From step 05 the server is a read-only window on the company's sales: three tools that run
// fixed, reviewed SQL (never SQL from the model), plus step 04's admin tool. The KV notes tools,
// note:// resources and summarize_notes prompt of steps 02 to 04 are gone; those steps' own
// Workers still serve them.
//
// The verified caller (user, company, current role) arrives in the request context, put there by
// src/index.ts after the token and the D1 membership check. It never comes from tool arguments.
// Each tool gets it at registration, so every query is scoped to the caller's company.
export function createServer(context: McpRequestContext): McpServer {
  const caller = callerFromAuthInfo(context.authInfo);
  const server = new McpServer({ name: "learn-mcp-step-06", version: "1.0.0" });
  registerDescribeSchema(server);
  registerAnswerBusinessQuestion(server, caller);
  registerCompareDesigns(server, caller);
  // Step 06: page through orders, and totals by month, product or customer.
  registerListOrders(server, caller);
  registerGetSalesSummary(server, caller);
  // Step 06: the first tool that writes: one order and its lines, in one transaction.
  registerCreateOrder(server, caller);
  registerListCompanyMembers(server, caller);
  return server;
}
