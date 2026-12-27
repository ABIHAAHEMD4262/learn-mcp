import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { canRead } from "../auth/scopes";
import type { TenantContext } from "../tenant";
import { Currency, currencyOf } from "../company/settings";
import { forTenant } from "../db/database";
import { PeriodInput, PeriodOutput, checkPeriod, describePeriod } from "../sales/period";
import { QUESTIONS, QUESTION_NAMES, ROW_CAP, type Row } from "../sales/questions";
import { databaseUnavailable, toolError, toolResult } from "./result";

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;

// Listed in the tool description so the model can match a user's words to a question name.
const QUESTION_LIST = QUESTION_NAMES.map((name) => `${name}: ${QUESTIONS[name].about}`).join("; ");

const AnswerInput = z.object({
  question: z.enum(QUESTION_NAMES, {
    error: `Unknown question. Use one of: ${QUESTION_NAMES.join(", ")}.`,
  }).describe("Which business question to answer. Pick the closest one; there is no free-form option."),
  ...PeriodInput,
  limit: z
    .number({ error: `Must be a whole number from 1 to ${MAX_LIMIT}, or left out for ${DEFAULT_LIMIT}.` })
    .int({ error: `Must be a whole number from 1 to ${MAX_LIMIT}.` })
    .min(1, { error: "Too small. Use at least 1." })
    .max(MAX_LIMIT, { error: `Too large. Use at most ${MAX_LIMIT}.` })
    .default(DEFAULT_LIMIT)
    .describe(
      `How many rows to return for ranked questions (largest_orders, slow_movers). Defaults to ${DEFAULT_LIMIT}, at most ${MAX_LIMIT}. Ignored by the others.`,
    ),
});

const Cell = z.union([z.string(), z.number(), z.null()]);

const AnswerOutput = z.object({
  question: z.enum(QUESTION_NAMES),
  title: z.string(),
  currency: Currency,
  period: PeriodOutput,
  columns: z.array(z.string()).describe("Column names, in order. Money columns are in `currency`."),
  rows: z.array(z.record(z.string(), Cell)).describe("The answer's rows, already sorted."),
  rowCount: z.number().int(),
  truncated: z.boolean().describe(`True when there were more than ${ROW_CAP} rows and only the first ${ROW_CAP} are shown: suggest a shorter date range.`),
});

export function registerAnswerBusinessQuestion(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        `Answer one of seven fixed questions about the signed-in user's company's sales, optionally for a date range. Use this for the specific questions below, such as slow movers, inactive customers, price changes, revenue by category or city, or the largest orders. It has no revenue by month, top products or best customers: use get_sales_summary for those. Money is in the currency it names. Each question runs a reviewed SQL query, so pick the question that matches and present its rows; don't guess numbers. Questions: ${QUESTION_LIST}.`,
      scopeChallenge: canRead,
      inputSchema: AnswerInput,
      outputSchema: AnswerOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ question, from, to, limit }) => {
      const backwards = checkPeriod(from, to);
      if (backwards) return toolError(backwards);

      const chosen = QUESTIONS[question];
      // The company comes from the verified tenant, never from the arguments.
      const params: unknown[] = [tenant.orgId, from ?? null, to ?? null];
      if (chosen.usesLimit) params.push(limit);

      let rows: Row[];
      let currency: string;
      try {
        [rows, currency] = await forTenant(tenant, async (query) => [await query<Row>(chosen.sql, params), await currencyOf(query, tenant.orgId)] as const);
      } catch (error) {
        return databaseUnavailable(error, `"${chosen.title}" could not be answered`);
      }

      // Unranked questions ask for ROW_CAP + 1 rows, so one extra row means there were more.
      const truncated = rows.length > ROW_CAP;
      if (truncated) rows = rows.slice(0, ROW_CAP);

      const columns = rows[0] ? Object.keys(rows[0]) : [];
      const period = describePeriod(from, to);
      const summary =
        rows.length === 0
          ? `${chosen.title} (${period}): no matching sales for your company.`
          : `${chosen.title} (${period}; money in ${currency}):\n` +
            rows.map((row) => "- " + columns.map((c) => `${c}: ${row[c] ?? "none"}`).join(", ")).join("\n") +
            (truncated ? `\n(Only the first ${ROW_CAP} rows. Try a shorter date range.)` : "");

      return toolResult(summary, {
        question,
        title: chosen.title,
        currency,
        period: { from: from ?? null, to: to ?? null },
        columns,
        rows,
        rowCount: rows.length,
        truncated,
      });
    },
  );
}
