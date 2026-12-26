import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { canRead } from "../auth/scopes";
import type { TenantContext } from "../tenant";
import { forTenant } from "../db/database";
import { MIN_SIMILARITY, embed, toVectorLiteral } from "../search/embed";
import { POLICY_SEARCH_SQL, type PassageRow, round3 } from "../search/queries";
import { databaseUnavailable, toolError, toolResult } from "./result";
import { safeError } from "../guard/log";

// Step 08: search the company's sales policies by meaning, and cite or abstain (book lesson 19.14).
//
// 1. Embed the question with the same model the passages were embedded with.
// 2. Inside forTenant (company set from the token, READ ONLY), find the three nearest passages.
// 3. Keep only passages at or above the model's minimum similarity. If none is left, abstain:
//    no passages, abstained: true, and a message telling the model to say the policies don't
//    cover it. A weak match is never handed over as if it were the policy.

const TOP = 3;
export const ABSTAIN_MESSAGE =
  "No policy passage is close enough to this question. Say that the policies do not cover it, and suggest asking a manager.";

const Input = z.object({
  question: z
    .string()
    .trim()
    .min(3, { error: "Ask a question of at least 3 characters." })
    .max(500, { error: "Too long. Ask in at most 500 characters." })
    .describe("The question about sales policy, in plain words, for example 'How much discount can a new customer get?'"),
});

const Passage = z.object({
  document: z.string().describe("The policy's short name, such as 'discounts'."),
  title: z.string().describe("The policy's title, such as 'Discounts'."),
  line: z.number().int().describe("The rule's number in that policy."),
  content: z.string().describe("The rule's exact text."),
  similarity: z.number().describe("How close the rule is to the question: 1 is a perfect match."),
});

const Output = z.object({
  question: z.string(),
  abstained: z.boolean().describe("True when no rule is close enough: then passages is empty and the policies don't cover the question."),
  message: z.string().nullable().describe("When abstained, what to tell the user."),
  passages: z.array(Passage).describe("Up to 3 rules, closest first. Cite each one you use as 'Title, line N'."),
  minimumSimilarity: z.number().describe("Rules below this similarity are left out."),
});

export function registerSearchSalesPolicy(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "search_sales_policy",
    {
      title: "Search sales policy",
      description:
        "Search the signed-in user's company's sales policies (discounts, returns, credit terms...) by meaning, and get up to 3 matching rules with where each comes from. " +
        "Answer ONLY from the returned passages, and cite every rule you use as 'Title, line N' (for example 'Discounts, line 1'). " +
        "If abstained is true, there are no passages: tell the user the policies don't cover this and suggest asking a manager. Never fill the gap from general knowledge or another company's practice.",
      scopeChallenge: canRead,
      inputSchema: Input,
      outputSchema: Output,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ question }) => {
      let model: string;
      let vector: number[];
      try {
        const result = await embed(env, [question]);
        model = result.model;
        vector = result.vectors[0]!;
      } catch (error) {
        console.error(`embedding error: ${safeError(error)}`);
        return toolError("The search service could not read the question right now. This is usually temporary: wait a moment and try again.");
      }
      const minimumSimilarity = MIN_SIMILARITY[model] ?? 1;

      let rows: PassageRow[];
      try {
        // The company comes from the verified tenant, never from the arguments.
        rows = await forTenant(tenant, (query) => query<PassageRow>(POLICY_SEARCH_SQL, [tenant.orgId, toVectorLiteral(vector), model, TOP]));
      } catch (error) {
        return databaseUnavailable(error, "the policies could not be searched");
      }

      const passages = rows
        .filter((r) => r.similarity >= minimumSimilarity)
        .map((r) => ({ document: r.document_id, title: r.title, line: r.line, content: r.content, similarity: round3(r.similarity) }));

      if (passages.length === 0) {
        return toolResult(ABSTAIN_MESSAGE, { question, abstained: true, message: ABSTAIN_MESSAGE, passages: [], minimumSimilarity });
      }
      const summary =
        `Matching policy rules, closest first. Cite each one you use as "Title, line N":\n` +
        passages.map((p) => `- ${p.title}, line ${p.line} (similarity ${p.similarity}): ${p.content}`).join("\n");
      return toolResult(summary, { question, abstained: false, message: null, passages, minimumSimilarity });
    },
  );
}
