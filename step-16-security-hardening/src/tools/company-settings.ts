import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { canAdminister, canRead } from "../auth/scopes";
import { askFirst, confirmationToken, orQuestion } from "../confirm";
import { CompanySettings, getSettings, updateSettings } from "../company/settings";
import type { TenantContext } from "../tenant";
import { databaseUnavailable, toolError, toolResult } from "./result";
import { refuseOverLimit } from "./write-limit";

// get_company_settings (everyone) and update_company_settings (admins only). Each company keeps
// its own values; the tools are the same for all of them (src/company/settings.ts).

const GetCompanySettingsInput = z.object({});

const UpdateCompanySettingsInput = z
  .object({
    currency: z
      .string()
      .regex(/^[A-Za-z]{3}$/, "Use a three-letter ISO 4217 code, such as USD, EUR or PKR.")
      .optional()
      .describe("Three-letter ISO 4217 currency code for reports, such as USD, EUR or PKR."),
    fiscalYearStartMonth: z.number().int().min(1).max(12).optional().describe("The month the fiscal year starts: 1 is January, 12 is December."),
    salesThreshold: z.number().min(0).max(1_000_000_000).optional().describe("Orders at or above this amount count as large sales."),
    confirmationToken,
  })
  .refine((v) => v.currency !== undefined || v.fiscalYearStartMonth !== undefined || v.salesThreshold !== undefined, {
    message: "Give at least one setting to change: currency, fiscalYearStartMonth or salesThreshold.",
  });

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function describe(s: CompanySettings): string {
  return `currency ${s.currency}, fiscal year starts in ${MONTHS[s.fiscalYearStartMonth - 1]}, large-sale threshold ${s.salesThreshold} ${s.currency}`;
}

export function registerCompanySettings(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Get the signed-in user's company settings: the currency its reports use, the month its fiscal year starts, and the sales threshold above which an order counts as large. Any member can read them.",
      scopeChallenge: canRead,
      inputSchema: GetCompanySettingsInput,
      outputSchema: CompanySettings,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const { settings } = await getSettings(tenant);
        return toolResult(`Your company's settings: ${describe(settings)}.`, settings);
      } catch (error) {
        return databaseUnavailable(error, "the settings could not be read");
      }
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Change one or more of the signed-in user's company settings: currency (ISO code), fiscalYearStartMonth (1 to 12) or salesThreshold. Only company admins can use it; for members it returns an error saying so. Settings not given stay as they are. The user is asked to confirm first.",
      scopeChallenge: canAdminister,
      inputSchema: UpdateCompanySettingsInput,
      outputSchema: orQuestion(CompanySettings),
      // Changes data, but setting the same values twice leaves the same result.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ confirmationToken, ...changes }, ctx) => {
      const refusal = await refuseOverLimit(tenant);
      if (refusal) return refusal;
      // The 403 of tool calls: the role read from D1 on this very request (src/tenant/resolve.ts).
      if (tenant.role !== "admin") {
        return toolError(
          "Forbidden: only company admins can change company settings, and you're a member of this company. Ask an admin of your company to make the change.",
        );
      }
      const parts = [
        changes.currency !== undefined && `currency ${changes.currency.toUpperCase()}`,
        changes.fiscalYearStartMonth !== undefined && `fiscal year starts in ${MONTHS[changes.fiscalYearStartMonth - 1]}`,
        changes.salesThreshold !== undefined && `large-sale threshold ${changes.salesThreshold}`,
      ].filter(Boolean);
      const question = await askFirst(ctx, tenant, confirmationToken, {
        tool: "update_company_settings",
        args: changes,
        message: `This changes your company's settings for everyone: ${parts.join(", ")}. The old values are not kept.`,
        word: "CHANGE",
      });
      if (question) return question;
      try {
        const settings = await updateSettings(tenant, { ...changes, currency: changes.currency?.toUpperCase() });
        return toolResult(`Saved. Your company's settings are now: ${describe(settings)}.`, settings);
      } catch (error) {
        return databaseUnavailable(error, "the settings were not changed");
      }
    },
  );
}
