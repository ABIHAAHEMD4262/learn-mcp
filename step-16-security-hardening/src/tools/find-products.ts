import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { canRead } from "../auth/scopes";
import type { TenantContext } from "../tenant";
import { forTenant } from "../db/database";
import { MIN_SIMILARITY, embed, toVectorLiteral } from "../search/embed";
import { PRODUCT_SEARCH_SQL, type ProductRow, round3 } from "../search/queries";
import { databaseUnavailable, toolError, toolResult } from "./result";
import { safeError } from "../guard/log";

// Step 08: find the company's products by what they are for, not by their exact name
// ("something to wipe a table" finds the all-purpose cleaner). Same steps as search_sales_policy:
// embed the request, search inside forTenant, keep only matches at or above the model's minimum.

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 10;

const Input = z.object({
  // Not called "query": no tool argument may look like it takes SQL (test/sales.test.ts).
  need: z
    .string()
    .trim()
    .min(3, { error: "Describe the product in at least 3 characters." })
    .max(300, { error: "Too long. Use at most 300 characters." })
    .describe("What the customer needs, in plain words, for example 'something to clean kitchen counters'."),
  limit: z
    .number({ error: `Must be a whole number from 1 to ${MAX_LIMIT}.` })
    .int({ error: `Must be a whole number from 1 to ${MAX_LIMIT}.` })
    .min(1, { error: "Too small. Use at least 1." })
    .max(MAX_LIMIT, { error: `Too large. Use at most ${MAX_LIMIT}.` })
    .default(DEFAULT_LIMIT)
    .describe(`How many products at most. Defaults to ${DEFAULT_LIMIT}.`),
});

const Product = z.object({
  name: z.string(),
  category: z.string(),
  listPrice: z.number(),
  description: z.string().describe("The product's description, which the match was made on."),
  similarity: z.number().describe("How close the description is to the request: 1 is a perfect match."),
});

const Output = z.object({
  need: z.string(),
  products: z.array(Product).describe("Closest first. Empty when nothing is close enough."),
  minimumSimilarity: z.number().describe("Products below this similarity are left out."),
});

export function registerFindProducts(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "find_products",
    {
      title: "Find products",
      description:
        "Find products in the signed-in user's company's products by what they are for, using the meaning of their descriptions, not their exact names. " +
        "Recommend only products this returns, by their exact name and list price, and say which description made it a match. " +
        "If products is empty, say the company sells nothing close enough; don't suggest products from general knowledge.",
      scopeChallenge: canRead,
      inputSchema: Input,
      outputSchema: Output,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ need, limit }) => {
      let model: string;
      let vector: number[];
      try {
        const result = await embed(env, [need]);
        model = result.model;
        vector = result.vectors[0]!;
      } catch (error) {
        console.error(`embedding error: ${safeError(error)}`);
        return toolError("The search service could not read the request right now. This is usually temporary: wait a moment and try again.");
      }
      const minimumSimilarity = MIN_SIMILARITY[model] ?? 1;

      let rows: ProductRow[];
      try {
        // The company comes from the verified tenant, never from the arguments.
        rows = await forTenant(tenant, (query) => query<ProductRow>(PRODUCT_SEARCH_SQL, [tenant.orgId, toVectorLiteral(vector), model, limit]));
      } catch (error) {
        return databaseUnavailable(error, "the products could not be searched");
      }

      const products = rows
        .filter((r) => r.similarity >= minimumSimilarity)
        .map((r) => ({ name: r.name, category: r.category, listPrice: r.list_price, description: r.description, similarity: round3(r.similarity) }));

      const summary =
        products.length === 0
          ? `No product is close enough to "${need}". Say so; don't suggest other products.`
          : `Products matching "${need}", closest first:\n` +
            products.map((p) => `- ${p.name} (${p.category}, ${p.listPrice.toFixed(2)}), similarity ${p.similarity}: ${p.description}`).join("\n");
      return toolResult(summary, { need, products, minimumSimilarity });
    },
  );
}
