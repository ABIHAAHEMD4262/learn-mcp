import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { canAdminister } from "../auth/scopes";
import { CompanyPlaybook, MonthlySalesTarget, ProductTerms, SignOffSteps, updatePlaybook } from "../company/playbook";
import { askFirst, confirmationToken, orQuestion } from "../confirm";
import type { TenantContext } from "../tenant";
import { databaseUnavailable, toolError, toolResult } from "./result";
import { refuseOverLimit } from "./write-limit";

// update_company_playbook (admins only): the settings behind the company-playbook skill. It stores
// them as plain data; src/skills/playbook.ts turns them into the skill each time it is read.

const UpdateCompanyPlaybookInput = z
  .object({
    monthlySalesTarget: MonthlySalesTarget.nullable()
      .optional()
      .describe("Revenue target for one calendar month, in the company's currency. null removes the target."),
    productTerms: ProductTerms.optional().describe(
      "What the company's own product terms mean, at most 10. Replaces the whole list; an empty list clears it.",
    ),
    signOffSteps: SignOffSteps.optional().describe(
      "Who or what must approve a monthly sales review, in order: at most 8 steps of up to 160 characters each. Replaces the whole list; an empty list clears it.",
    ),
    confirmationToken,
  })
  .refine((v) => v.monthlySalesTarget !== undefined || v.productTerms !== undefined || v.signOffSteps !== undefined, {
    message: "Give at least one part to change: monthlySalesTarget, productTerms or signOffSteps.",
  });

export function registerCompanyPlaybook(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "update_company_playbook",
    {
      title: "Update company playbook",
      description:
        "Change the signed-in user's company playbook: its monthly sales target, what its product terms mean, or the sign-off steps for a monthly sales review. Only company admins can use it; for members it returns an error saying so. " +
        "Parts not given stay as they are, but a list that is given replaces the old list completely. " +
        "Everyone in the company will see the text, so show the admin the exact new values first, and call it only once they confirm. The user is asked to confirm first.",
      scopeChallenge: canAdminister,
      inputSchema: UpdateCompanyPlaybookInput,
      outputSchema: orQuestion(CompanyPlaybook),
      // Destructive: a list that is given replaces the old one, which isn't kept.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ confirmationToken, ...changes }, ctx) => {
      const refusal = await refuseOverLimit(tenant);
      if (refusal) return refusal;
      // The role was read from D1 on this very request (src/tenant/resolve.ts).
      if (tenant.role !== "admin") {
        return toolError(
          "Forbidden: only company admins can change the company playbook, and you're a member of this company. Ask an admin of your company to make the change.",
        );
      }
      const { monthlySalesTarget: target, productTerms, signOffSteps } = changes;
      // The new text itself is shown, as quotations, so the admin can read what everyone will get.
      const parts = [
        target !== undefined && (target === null ? "remove the monthly sales target" : `set the monthly sales target to ${target}`),
        productTerms && (productTerms.length === 0 ? "delete all product terms" : `replace all product terms with ${JSON.stringify(productTerms)}`),
        signOffSteps && (signOffSteps.length === 0 ? "delete all sign-off steps" : `replace all sign-off steps with ${JSON.stringify(signOffSteps)}`),
      ].filter(Boolean);
      const question = await askFirst(ctx, tenant, confirmationToken, {
        tool: "update_company_playbook",
        args: changes,
        message: `This changes the playbook that everyone's assistant in your company reads. It will: ${parts.join("; ")}. The old values are not kept.`,
        word: "CHANGE",
      });
      if (question) return question;
      try {
        const playbook = await updatePlaybook(tenant, changes);
        return toolResult(
          "Saved. The company-playbook skill now has these values for everyone in your company. Apps that support skills may ask each person to approve the changed skill.",
          playbook,
        );
      } catch (error) {
        return databaseUnavailable(error, "the playbook was not changed");
      }
    },
  );
}
