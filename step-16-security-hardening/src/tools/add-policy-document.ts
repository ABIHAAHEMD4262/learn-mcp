import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { canAdminister } from "../auth/scopes";
import { askFirst, confirmationToken, orQuestion } from "../confirm";
import type { TenantContext } from "../tenant";
import { forTenant } from "../db/database";
import { embed, toVectorLiteral } from "../search/embed";
import { COUNT_RULES_SQL, DELETE_DOCUMENT_SQL, INSERT_DOCUMENT_SQL, INSERT_PASSAGES_SQL } from "../search/queries";
import { MAX_DOCUMENT_CHARACTERS, MAX_RULES, splitIntoPassages } from "../search/split";
import { databaseUnavailable, toolError, toolResult } from "./result";
import { refuseOverLimit } from "./write-limit";
import { safeError } from "../guard/log";

// Step 08, prompt 6: let a company admin add or replace one sales policy document.
//
// The same steps as `npm run embed`, for one document, inside the Worker:
// 1. split the text into one passage per numbered rule (src/search/split.ts, the same splitter);
// 2. embed every passage with the Worker's model (outside the transaction: it's a network call);
// 3. in ONE write transaction for the caller's company (forTenant): delete the old document
//    (its passages go with it), insert the new one and all its passages. A failure anywhere
//    leaves the old document exactly as it was.
// The company comes from the verified token, never from the arguments.

const Input = z.object({
  name: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, {
      error: "Use a short name of lower-case letters, digits and hyphens, such as 'discounts' or 'credit-terms'.",
    })
    .describe("The policy's short name, such as 'discounts'. A document with this name is replaced."),
  text: z
    .string()
    .max(MAX_DOCUMENT_CHARACTERS, { error: `Too long. A document can have at most ${MAX_DOCUMENT_CHARACTERS} characters.` })
    .describe(
      `The whole policy: an optional '# Title' line, then each rule on its own line starting '1. ', '2. ' and so on (at most ${MAX_RULES} rules). ` +
        "A rule that wraps continues on the next line.",
    ),
  confirmationToken,
});

const Output = z.object({
  name: z.string(),
  title: z.string(),
  rules: z.number().int().describe("How many rules (passages) the document now has."),
  replaced: z.boolean().describe("True when a document with this name existed and was replaced."),
});

export function registerAddPolicyDocument(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "add_policy_document",
    {
      title: "Add a policy document",
      description:
        "Add a sales policy document to the signed-in user's company, or replace the one with the same name, so search_sales_policy can find and cite its rules. Only company admins can use it. " +
        "Replacing is complete: rules left out of the new text are gone. Show the admin the name and the rules first, and call it only once they confirm. The user is asked to confirm first.",
      scopeChallenge: canAdminister,
      inputSchema: Input,
      outputSchema: orQuestion(Output),
      // Replacing a document removes its old rules: destructive. Sending the same text twice
      // leaves the same document: idempotent.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ name, text, confirmationToken }, ctx) => {
      const refusal = await refuseOverLimit(tenant);
      if (refusal) return refusal;
      if (tenant.role !== "admin") {
        return toolError(
          "Forbidden: only company admins can add policy documents, and you're a member of this company. Ask an admin of your company to do it.",
        );
      }

      let split;
      try {
        split = splitIntoPassages(text);
      } catch (error) {
        return toolError(`${(error as Error).message} Nothing was changed.`);
      }
      const title = split.title ?? name;
      if (title.length > 200) return toolError("The title is too long: use at most 200 characters. Nothing was changed.");

      let old: { title: string; rules: number } | undefined;
      try {
        [old] = await forTenant(tenant, (query) => query<{ title: string; rules: number }>(COUNT_RULES_SQL, [tenant.orgId, name]));
      } catch (error) {
        return databaseUnavailable(error, "the document was not saved");
      }
      const question = await askFirst(ctx, tenant, confirmationToken, {
        tool: "add_policy_document",
        // Whether there is an old document is part of the question. If a colleague adds one before the yes
        // arrives, that yes was for something else.
        args: { name, text, replaces: old ?? null },
        message: old
          ? `This REPLACES the policy "${old.title}" (${name}, ${old.rules} rules) with "${title}" (${split.passages.length} rules). The old rules are deleted and can't be brought back.`
          : `This adds the policy "${title}" (${name}, ${split.passages.length} rules). Everyone in your company will get its rules as company policy.`,
        word: name,
      });
      if (question) return question;

      let model: string;
      let vectors: number[][];
      try {
        ({ model, vectors } = await embed(env, split.passages.map((p) => p.content)));
      } catch (error) {
        console.error(`embedding error: ${safeError(error)}`);
        return toolError("The search service could not read the document right now, so nothing was changed. This is usually temporary: try again in a moment.");
      }

      let replaced: boolean;
      try {
        replaced = await forTenant(
          tenant,
          async (query) => {
            const old = await query(DELETE_DOCUMENT_SQL, [tenant.orgId, name]);
            await query(INSERT_DOCUMENT_SQL, [tenant.orgId, name, title]);
            await query(INSERT_PASSAGES_SQL, [
              tenant.orgId,
              name,
              model,
              split.passages.map((p) => p.line),
              split.passages.map((p) => p.content),
              vectors.map(toVectorLiteral),
            ]);
            return old.length > 0;
          },
          "write",
        );
      } catch (error) {
        return databaseUnavailable(error, "the document was not saved");
      }

      const rules = split.passages.length;
      return toolResult(
        `${replaced ? "Replaced" : "Added"} "${title}" (${name}) with ${rules} rule(s). search_sales_policy can find them now.`,
        { name, title, rules, replaced },
      );
    },
  );
}
