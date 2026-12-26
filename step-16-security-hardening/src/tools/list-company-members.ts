import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { canAdminister } from "../auth/scopes";
import { MEMBER_LIST_LIMIT, listMembers } from "../auth/companies";
import { safeError } from "../guard/log";
import { oneLine } from "../guard/text";
import type { TenantContext } from "../tenant";
import { toolError, toolResult } from "./result";

// An admin-only tool, to show a role check at work. Everyone sees it in tools/list, so a member
// who asks for it gets a clear "admins only" answer instead of a mystery; the check itself runs
// on every call, against the role read from D1 for this request (src/tenant/resolve.ts).

const ListCompanyMembersInput = z.object({});

const CompanyMemberOutput = z.object({
  name: z.string(),
  email: z.string(),
  role: z.enum(["admin", "member"]),
  joinedAt: z.string().describe("When they joined the company, as an ISO 8601 timestamp."),
});

const ListCompanyMembersOutput = z.object({
  members: z.array(CompanyMemberOutput).describe("The company's people, admins first, then by name."),
  returned: z.number().int(),
  truncated: z.boolean().describe(`True when the company has more than ${MEMBER_LIST_LIMIT} people and the list was cut.`),
});

export function registerListCompanyMembers(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in the signed-in user's company, with each person's name, email, role (admin or member) and join date. Only company admins can use this tool; for anyone else it returns an error saying so.",
      scopeChallenge: canAdminister,
      inputSchema: ListCompanyMembersInput,
      outputSchema: ListCompanyMembersOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      // The 403 of tool calls: a clear, recoverable error that says why and what to do.
      if (tenant.role !== "admin") {
        return toolError(
          "Forbidden: only company admins can list members, and you're a member of this company. Ask an admin of your company if you need the list.",
        );
      }

      let members: Awaited<ReturnType<typeof listMembers>>;
      try {
        members = await listMembers(tenant.orgId);
      } catch (error) {
        console.error(`member list error: ${safeError(error)}`);
        return toolError("The member list could not be read just now. This is usually temporary: try again in a moment.");
      }

      const truncated = members.length > MEMBER_LIST_LIMIT;
      const shown = members.slice(0, MEMBER_LIST_LIMIT);
      const summary =
        `Your company has ${shown.length}${truncated ? "+" : ""} member${shown.length === 1 ? "" : "s"}:\n` +
        shown.map((m) => `- ${oneLine(m.name)} (${m.email}), ${m.role}`).join("\n");
      return toolResult(summary, { members: shown, returned: shown.length, truncated });
    },
  );
}
