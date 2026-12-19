import { neon } from "@neondatabase/serverless";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { toVectorLiteral } from "../src/search/embed";
import { POLICY_SEARCH_SQL } from "../src/search/queries";
import { TEST_MODEL, testEmbed } from "../src/search/test-embedder";
import { asTenant } from "./helpers";

// Step 08, prompt 8: the HNSW indexes (db/migrations/0011) and why forTenant() turns on pgvector's
// iterative scan, against step-10-dev.
//
// 1. Both vector columns have an HNSW index for cosine distance, in every tenant database.
// 2. One index holds every company's vectors, and the company filter runs AFTER the index. With
//    the index forced and its search width cut to one row (hnsw.ef_search = 1), a plain index
//    scan hands back one candidate, so a company with three passages gets at most one. With
//    hnsw.iterative_scan = strict_order, as forTenant() sets it, the index keeps going and the
//    company gets all three. This runs as mcp_connector, under row-level security, like a tool.

const SUFFIX = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
const ORG = `zz_index_${SUFFIX}`;
const RULES = [
  "A new customer may get a discount on their first order.",
  "A repeat customer may get a discount on any order over 100 dollars.",
  "A discount above the limit needs a manager to approve the order.",
];
const QUESTION = "What discount can a new customer get on an order?";

const connector = () => neon(env.CONNECTOR_DATABASE_URL);

beforeAll(async () => {
  if (!env.MIGRATION_DATABASE_URL || !env.CONNECTOR_DATABASE_URL) {
    throw new Error("These tests need MIGRATION_DATABASE_URL (owner) and CONNECTOR_DATABASE_URL (mcp_connector) for step-10-dev in .dev.vars.");
  }
  await asTenant(env.MIGRATION_DATABASE_URL, ORG, [
    ["INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, 'discounts', 'Discounts')", [ORG]],
    ...RULES.map((content, i): [string, unknown[]] => [
      `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
       VALUES ($1, 'discounts', $2, $3, $4::vector, $5)`,
      [ORG, i + 1, content, toVectorLiteral(testEmbed(content)), TEST_MODEL],
    ]),
  ]);
});

afterAll(async () => {
  if (!env.MIGRATION_DATABASE_URL) return;
  await asTenant(env.MIGRATION_DATABASE_URL, ORG, [["DELETE FROM policy_documents WHERE org_id = $1", [ORG]]]);
});

describe("vector indexes", () => {
  it.each([
    ["neondb", () => env.MIGRATION_DATABASE_URL],
    ["stockroom_enterprise", () => env.ENTERPRISE_MIGRATION_DATABASE_URL],
  ])("%s has an HNSW cosine index on both vector columns", async (_name, url) => {
    const rows = await neon(url()).query(
      `SELECT tablename, indexdef FROM pg_indexes
       WHERE schemaname = 'public' AND tablename IN ('policy_passages', 'products') AND indexdef LIKE '%USING hnsw%'
       ORDER BY tablename`,
    );
    expect(rows.map((r) => r.tablename)).toEqual(["policy_passages", "products"]);
    for (const row of rows) expect(row.indexdef).toContain("vector_cosine_ops");
  });

  // Runs the policy search as mcp_connector with the index forced, and returns the rows and plan.
  async function forcedSearch(iterative: "off" | "strict_order") {
    const sql = connector();
    const params = [ORG, toVectorLiteral(testEmbed(QUESTION)), TEST_MODEL, 3];
    const settings = [
      sql.query("SELECT set_config('app.tenant_id', $1, true)", [ORG]),
      sql.query("SELECT set_config('hnsw.iterative_scan', $1, true)", [iterative]),
      // Only in this test: make Postgres use the index at this tiny size, and search narrowly.
      sql.query("SELECT set_config('enable_seqscan', 'off', true), set_config('enable_sort', 'off', true)"),
      sql.query("SELECT set_config('hnsw.ef_search', '1', true)"),
    ];
    const results = await sql.transaction(
      [...settings, sql.query(`EXPLAIN (COSTS OFF) ${POLICY_SEARCH_SQL}`, params), sql.query(POLICY_SEARCH_SQL, params)],
      { readOnly: true },
    );
    const plan = (results.at(-2) as Record<string, string>[]).map((r) => r["QUERY PLAN"]).join("\n");
    return { rows: results.at(-1) as Record<string, unknown>[], plan };
  }

  it("a plain index scan can leave a company short; the iterative scan forTenant() sets does not", async () => {
    const plain = await forcedSearch("off");
    expect(plain.plan).toContain("policy_passages_embedding_hnsw");
    expect(plain.rows.length).toBeLessThanOrEqual(1);

    const iterative = await forcedSearch("strict_order");
    expect(iterative.plan).toContain("policy_passages_embedding_hnsw");
    expect(iterative.rows).toHaveLength(3);
    // Still only this company's rows, nearest first.
    for (const row of iterative.rows) expect(RULES).toContain(row.content);
    const similarities = iterative.rows.map((r) => Number(r.similarity));
    expect([...similarities].sort((a, b) => b - a)).toEqual(similarities);
  });
});
