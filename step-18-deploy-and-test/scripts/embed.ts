import { Client } from "@neondatabase/serverless";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { chooseTarget } from "./target.ts";
import { TENANT_DATABASES, withDatabase } from "../tenant-databases.ts";
import { splitIntoPassages, type SplitDocument } from "../src/search/split.ts";
import { BGE_M3, checkVectors, toVectorLiteral } from "../src/search/embed.ts";
import { TEST_MODEL, testEmbed } from "../src/search/test-embedder.ts";

// Embeds one company's policies and product descriptions and stores them, so the search tools
// have something to search (step 08, prompt 4). Run it with your company's ID:
//
//   npm run embed -- <company-id> --policies=shared                         step-18-dev, shared database
//   npm run embed -- <company-id> --policies=enterprise --database=stockroom_enterprise
//   ... --target=staging                                                    step-18-staging (or --target=production)
//
// --policies names a folder under policies/. Each .md file in it is one document; its file name
// (without .md) is the document's short name, such as "discounts". Each numbered rule becomes one
// passage (src/search/split.ts, the same splitter add_policy_document uses).
//
// Where the embeddings come from:
//   - bge-m3 on Workers AI, through Cloudflare's REST API with WORKERS_AI_API_TOKEN and
//     WORKERS_AI_ACCOUNT_ID from .dev.vars. The Worker uses the same model through its AI binding,
//     so stored passages and the Worker's questions are on the same "map" of meaning.
//   - the test embedder, when .dev.vars says EMBEDDINGS=test (no network, no token).
//
// Safe to run again: each document named in the folder is replaced as a whole (its old passages
// go with it), and every product description is embedded again. Documents that are NOT in the
// folder are left alone. Everything happens in ONE transaction: a failure leaves the company's
// policies exactly as they were.
//
// Cost: bge-m3 costs about 1,075 neurons per million tokens, and the free allowance is 10,000
// neurons a day. One run here is a few thousand tokens, so a few neurons.

const args = process.argv.slice(2);
const orgId = args.find((a) => !a.startsWith("--"))?.trim();
const folder = args.find((a) => a.startsWith("--policies="))?.slice("--policies=".length);
if (!orgId || !folder) {
  console.error("Usage: npm run embed -- <company-id> --policies=<folder under policies/> [--database=<name>] [--target=staging|production]");
  process.exit(1);
}
// Only a plain folder name, so the script can't be pointed at files outside policies/.
if (!/^[a-z0-9-]+$/.test(folder)) {
  console.error(`--policies must be a folder name under policies/, such as shared or enterprise.`);
  process.exit(1);
}
let target;
try {
  target = chooseTarget(args.filter((a) => a.startsWith("--target")));
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
const database = args.find((a) => a.startsWith("--database="))?.slice("--database=".length) ?? "neondb";
if (!TENANT_DATABASES.some((d) => d.database === database)) {
  console.error(`Unknown database ${database}. Use one of: ${TENANT_DATABASES.map((d) => d.database).join(", ")}.`);
  process.exit(1);
}

// 1. Read and split every document first, so a badly written file stops the run before any
//    network call or database change.
const dir = join(import.meta.dirname, "..", "policies", folder);
let files: string[];
try {
  files = readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
} catch {
  console.error(`There is no folder policies/${folder}.`);
  process.exit(1);
}
if (files.length === 0) {
  console.error(`policies/${folder} has no .md files.`);
  process.exit(1);
}
type Doc = { documentId: string } & SplitDocument;
const documents: Doc[] = [];
for (const file of files) {
  const documentId = file.slice(0, -".md".length);
  try {
    documents.push({ documentId, ...splitIntoPassages(readFileSync(join(dir, file), "utf8")) });
  } catch (error) {
    console.error(`policies/${folder}/${file}: ${(error as Error).message}`);
    process.exit(1);
  }
}

// 2. Embeddings: the test embedder, or bge-m3 through the REST API.
const useTest = process.env.EMBEDDINGS === "test";
const model = useTest ? TEST_MODEL : BGE_M3;
const token = process.env.WORKERS_AI_API_TOKEN;
const account = process.env.WORKERS_AI_ACCOUNT_ID;
if (!useTest && (!token || !account || token.startsWith("replace-") || account.startsWith("replace-"))) {
  console.error("Add WORKERS_AI_API_TOKEN and WORKERS_AI_ACCOUNT_ID to .dev.vars (see .dev.vars.example), or set EMBEDDINGS=test.");
  process.exit(1);
}

async function embedTexts(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  if (useTest) return checkVectors(texts.map(testEmbed), texts.length, model);
  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += 50) {
    const batch = texts.slice(i, i + 50);
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account!)}/ai/run/${BGE_M3}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ text: batch }),
    });
    // Never print the token: only the status and Cloudflare's own error messages.
    const body = (await response.json().catch(() => null)) as
      | { success?: boolean; result?: { data?: unknown }; errors?: { message?: string }[] }
      | null;
    if (!response.ok || !body?.success) {
      const reason = body?.errors?.map((e) => e.message).join("; ") || `HTTP ${response.status}`;
      throw new Error(`Workers AI refused the request (${reason}). Check WORKERS_AI_API_TOKEN and WORKERS_AI_ACCOUNT_ID.`);
    }
    vectors.push(...checkVectors(body.result?.data, batch.length, model));
  }
  return vectors;
}

console.log(`Branch: ${target.branch}. Database: ${database}. Model: ${model}.`);
const client = new Client(withDatabase(target.url, database));
try {
  await client.connect();
} catch (error) {
  console.error(`Could not connect to Neon (${error instanceof Error ? error.message : "network error"}). Check the connection string for ${target.branch} in .dev.vars.`);
  process.exit(1);
}

try {
  // The company must exist in this database: its products are the sign that it was seeded here.
  // (Policies for a company in the wrong database would never be found by the Worker's router.)
  const products = await client.query<{ product_id: number; description: string }>(
    "SELECT product_id, description FROM products WHERE org_id = $1 AND description IS NOT NULL ORDER BY product_id",
    [orgId],
  );
  const known = await client.query("SELECT 1 FROM products WHERE org_id = $1 LIMIT 1", [orgId]);
  if (known.rowCount === 0) {
    throw new Error(`Company ${orgId} has no products in ${database} on ${target.branch}. Run npm run db:seed for it first, with the same --database.`);
  }

  // Embed everything before the transaction starts, so the transaction stays short.
  const passageTexts = documents.flatMap((d) => d.passages.map((p) => p.content));
  const passageVectors = await embedTexts(passageTexts);
  const productVectors = await embedTexts(products.rows.map((p) => p.description));

  await client.query("BEGIN");
  // Set the company the way the Worker does (db/migrations/0008). On Neon the owner bypasses
  // row-level security, so every statement also names the company itself ($1).
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  let n = 0;
  for (const doc of documents) {
    // Deleting the document deletes its passages too (ON DELETE CASCADE), so a rule removed from
    // the file disappears from search.
    await client.query("DELETE FROM policy_documents WHERE org_id = $1 AND document_id = $2", [orgId, doc.documentId]);
    await client.query(
      "INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, $2, $3)",
      [orgId, doc.documentId, doc.title ?? doc.documentId],
    );
    for (const passage of doc.passages) {
      await client.query(
        `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
         VALUES ($1, $2, $3, $4, $5::vector, $6)`,
        [orgId, doc.documentId, passage.line, passage.content, toVectorLiteral(passageVectors[n++]!), model],
      );
    }
    console.log(`${doc.documentId}: ${doc.passages.length} passage(s)`);
  }
  for (const [i, product] of products.rows.entries()) {
    await client.query(
      `UPDATE products SET description_embedding = $3::vector, description_model = $4
       WHERE org_id = $1 AND product_id = $2`,
      [orgId, product.product_id, toVectorLiteral(productVectors[i]!), model],
    );
  }
  console.log(`products: ${products.rows.length} description(s) embedded`);
  await client.query("COMMIT");
  console.log(`Done: company ${orgId} can now be searched by meaning.`);
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  console.error(`Nothing was changed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await client.end();
}
