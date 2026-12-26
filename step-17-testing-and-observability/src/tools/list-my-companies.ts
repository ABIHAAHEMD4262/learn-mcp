import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { canRead } from "../auth/scopes";
import { companiesFor } from "../auth/companies";
import { oneLine } from "../guard/text";
import type { TenantContext } from "../tenant";
import { toolError, toolResult } from "./result";
import { safeError } from "../guard/log";

// Which companies the signed-in user belongs to, and which one this connection works in.
// It never changes the company: a token speaks for one company for its whole life, chosen when the
// user connected. To work in another company, the user disconnects and connects again and picks
// it on the company page. No tool takes a company ID (step 7 practice question 4).

const ListMyCompaniesInput = z.object({});

const ListMyCompaniesOutput = z.object({
  companies: z.array(
    z.object({
      name: z.string(),
      role: z.enum(["admin", "member"]),
      current: z.boolean().describe("True for the company this connection works in."),
    }),
  ),
  howToSwitch: z.string(),
});

const HOW_TO_SWITCH =
  "This connection always works in one company. To work in another, disconnect this server in Claude or ChatGPT, connect it again, and choose that company when asked.";

export function registerListMyCompanies(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List the companies the signed-in user belongs to, their role in each, and which one this connection is working in. It does not switch companies: to work in another company the user must reconnect the server and pick it.",
      scopeChallenge: canRead,
      inputSchema: ListMyCompaniesInput,
      outputSchema: ListMyCompaniesOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      let companies: Awaited<ReturnType<typeof companiesFor>>;
      try {
        companies = await companiesFor(tenant.userId);
      } catch (error) {
        console.error(`company list error (org ${tenant.orgId}, request ${tenant.requestId}): ${safeError(error)}`);
        return toolError("Your companies could not be read just now. This is usually temporary: try again in a moment.");
      }
      const shown = companies.map((c) => ({ name: c.name, role: c.role, current: c.id === tenant.orgId }));
      const summary =
        `You belong to ${shown.length} compan${shown.length === 1 ? "y" : "ies"}:\n` +
        shown.map((c) => `- ${oneLine(c.name)} (${c.role})${c.current ? ", this connection" : ""}`).join("\n") +
        `\n${HOW_TO_SWITCH}`;
      return toolResult(summary, { companies: shown, howToSwitch: HOW_TO_SWITCH });
    },
  );
}
