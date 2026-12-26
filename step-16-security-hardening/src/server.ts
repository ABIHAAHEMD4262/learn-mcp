import { McpServer, type McpRequestContext } from "@modelcontextprotocol/server";
import { tenantFromAuthInfo } from "./tenant";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerSkills } from "./skills";
import { registerBulkImportOrders } from "./tools/bulk-import-orders";
import { registerCompanyPlaybook } from "./tools/company-playbook";
import { registerCompanySettings } from "./tools/company-settings";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerDraftOrder } from "./tools/draft-order";
import { registerGetImportStatus } from "./tools/get-import-status";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListMyCompanies } from "./tools/list-my-companies";
import { registerListRecentEvents } from "./tools/list-recent-events";
import { registerListOrders } from "./tools/list-orders";
import { registerMemberTools } from "./tools/members";
import { registerOpenOrderForm } from "./tools/open-order-form";
import { registerAddPolicyDocument } from "./tools/add-policy-document";
import { registerFindProducts } from "./tools/find-products";
import { registerApproveReport } from "./tools/approve-report";
import { registerEvents } from "./events/protocol";
import { guardTools } from "./guard";
import { registerReportTasks } from "./tasks";
import { registerGenerateSalesReport } from "./tools/generate-sales-report";
import { registerGetReportStatus } from "./tools/get-report-status";
import { registerStartSalesReport } from "./tools/start-sales-report";
import { registerSearchSalesPolicy } from "./tools/search-sales-policy";
import { registerWidgetResources } from "./widgets";

// The factory: called once per request, so each request gets its own server and nothing from
// one request can leak into another. The sales data lives in Neon Postgres, not here.
//
// From step 05 the server is a read-only window on the company's sales: three tools that run
// fixed, reviewed SQL (never SQL from the model), plus step 04's admin tool. The KV notes tools,
// note:// resources and summarize_notes prompt of steps 02 to 04 are gone; those steps' own
// Workers still serve them.
//
// The tenant context (company, user, current role, tier, request ID) arrives in the request
// context, put there by src/index.ts after the token and the D1 membership check (src/tenant/).
// It never comes from tool arguments. Each tool gets it at registration, so every query is scoped
// to that company. Resources and prompts, if a later step adds any, get it the same way.
export function createServer(context: McpRequestContext): McpServer {
  const tenant = tenantFromAuthInfo(context.authInfo);
  const server = new McpServer({ name: "learn-mcp-step-16", version: "1.0.0" });
  // Step 16: input checks, limits, marked results and the audit log, for every tool below.
  guardTools(server, tenant);
  registerDescribeSchema(server, tenant);
  registerAnswerBusinessQuestion(server, tenant);
  registerCompareDesigns(server, tenant);
  // Step 06: page through orders, and totals by month, product or customer.
  registerListOrders(server, tenant);
  registerGetSalesSummary(server, tenant);
  // Step 06: the first tool that writes: one order and its lines, in one transaction.
  registerCreateOrder(server, tenant);
  // Step 11: an order built over several calls, kept in the user's own Durable Object until
  // submit_draft saves it through the same code as create_order.
  registerDraftOrder(server, tenant);
  // Step 12: many orders from a CSV, saved in the background through a queue.
  registerBulkImportOrders(server, tenant);
  registerGetImportStatus(server, tenant);
  // Step 13: a yearly report, built in the background by a Workflow.
  registerStartSalesReport(server, tenant);
  registerGetReportStatus(server, tenant);
  // Step 14: the same Workflow as an MCP task, for clients with the Tasks extension.
  registerGenerateSalesReport(server, tenant);
  registerReportTasks(server, tenant);
  // Step 15: what happened in the company, for clients with the Events extension.
  registerEvents(server, tenant);
  // The same events as a plain tool, for every other client.
  registerListRecentEvents(server, tenant);
  // An admin's approval, which the waiting Workflow run needs before it publishes.
  registerApproveReport(server, tenant);
  registerListCompanyMembers(server, tenant);
  // Step 07: the company itself: which companies you're in, its settings, and its members.
  registerListMyCompanies(server, tenant);
  registerCompanySettings(server, tenant);
  registerMemberTools(server, tenant);
  // Step 08: search by meaning, citing what it found or saying the policies don't cover it.
  registerSearchSalesPolicy(server, tenant);
  registerFindProducts(server, tenant);
  // Admins add or replace policy documents.
  registerAddPolicyDocument(server, tenant);
  // Step 09: the MCP Apps widgets (ui:// resources). The same HTML for every company: data only
  // ever arrives in a tool result.
  registerWidgetResources(server);
  // The OrderForm widget's tool: read-only. The widget's own button calls create_order.
  registerOpenOrderForm(server, tenant);
  // Step 10: the skills (the shared review, plus this company's own playbook), and the admin tool
  // that edits the settings the playbook is built from.
  registerCompanyPlaybook(server, tenant);
  registerSkills(server, tenant);
  return server;
}
