import { Client } from "@neondatabase/serverless";
import { chooseTarget } from "./target.ts";
import { TENANT_DATABASES, withDatabase } from "../tenant-databases.ts";
import { POLICY_SEARCH_SQL, PRODUCT_SEARCH_SQL } from "../src/search/queries.ts";
import { DIMENSIONS } from "../src/search/embed.ts";

// Shows how Postgres runs the two searches, and what search by meaning costs (step 08, prompt 8).
// Read only: it changes nothing, and calls no AI model (the question is an existing passage's
// own vector, so it needs no token).
//
//   npm run db:explain                          step-18-dev, the demo company
//   npm run db:explain -- <company-id>          step-18-dev, another company
//   npm run db:explain -- <id> --target=staging the staging branch (or production)
//
// For each tenant database it prints:
// 1. the pgvector version, the row counts and the vector indexes;
// 2. EXPLAIN ANALYZE of each search as the Worker runs it: at this size, a Seq Scan (exact);
// 3. the same with Postgres told to avoid the scan and the sort, to show the HNSW index CAN
//    answer the query (Index Scan using ..._hnsw) once a table is big enough to be worth it;
// 4. the storage per thousand passages, measured from the real rows and index, and the Workers AI
//    cost of embedding them.
//
// It connects as the owner (.dev.vars), which on Neon bypasses row-level security, so the plans
// show no policy filter; every search still filters by org_id itself.

const args = process.argv.slice(2);
const orgId = args.find((a) => !a.startsWith("--"))?.trim() || "demo";
let target;
try {
  target = chooseTarget(args.filter((a) => a.startsWith("--target")));
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}

// Workers AI price for bge-m3 (developers.cloudflare.com/workers-ai/platform/pricing, checked
// 2026-12-15): $0.012 per million input tokens = 1,075 neurons; 10,000 neurons a day are free.
const USD_PER_MILLION_TOKENS = 0.012;
const NEURONS_PER_MILLION_TOKENS = 1075;
const FREE_NEURONS_PER_DAY = 10_000;
// A rough rule for English text: about four characters per token.
const CHARS_PER_TOKEN = 4;

const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`;
const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

async function explain(client: Client, label: string, sql: string, params: unknown[], forceIndex: boolean) {
  await client.query("BEGIN READ ONLY");
  try {
    // The same settings forTenant() gives every Worker transaction (src/db/database.ts).
    await client.query("SELECT set_config('app.tenant_id', $1, true), set_config('hnsw.iterative_scan', 'strict_order', true)", [orgId]);
    if (forceIndex) {
      // Not something to do in the Worker: only here, to show the index can be used.
      await client.query("SET LOCAL enable_seqscan = off");
      await client.query("SET LOCAL enable_sort = off");
    }
    const plan = await client.query<{ "QUERY PLAN": string }>(`EXPLAIN (ANALYZE, COSTS OFF, SUMMARY ON) ${sql}`, params);
    console.log(`\n  ${label}`);
    for (const row of plan.rows) console.log(`    ${row["QUERY PLAN"]}`);
  } finally {
    await client.query("ROLLBACK");
  }
}

console.log(`Branch: ${target.branch}. Company: ${orgId}.`);
for (const db of TENANT_DATABASES) {
  const client = new Client(withDatabase(target.url, db.database));
  try {
    await client.connect();
  } catch (error) {
    console.error(`Could not connect to ${db.database} (${error instanceof Error ? error.message : "network error"}). Check .dev.vars.`);
    process.exit(1);
  }
  try {
    console.log(`\n=== ${db.database} (${db.tier}) ===`);
    const version = await client.query<{ extversion: string }>("SELECT extversion FROM pg_extension WHERE extname = 'vector'");
    if (version.rowCount === 0) {
      console.log("pgvector isn't enabled here: run npm run db:migrate first.");
      continue;
    }
    console.log(`pgvector ${version.rows[0]!.extversion}`);

    const counts = await client.query<{ passages: number; company_passages: number; products: number; company_products: number }>(
      `SELECT (SELECT count(*) FROM policy_passages)::int AS passages,
              (SELECT count(*) FROM policy_passages WHERE org_id = $1)::int AS company_passages,
              (SELECT count(*) FROM products WHERE description_embedding IS NOT NULL)::int AS products,
              (SELECT count(*) FROM products WHERE org_id = $1 AND description_embedding IS NOT NULL)::int AS company_products`,
      [orgId],
    );
    const c = counts.rows[0]!;
    console.log(`Passages: ${c.passages} in all, ${c.company_passages} for ${orgId}. Embedded products: ${c.products} in all, ${c.company_products} for ${orgId}.`);

    const indexes = await client.query<{ indexname: string; size: string }>(
      `SELECT indexname, pg_size_pretty(pg_relation_size(format('public.%I', indexname)::regclass)) AS size
       FROM pg_indexes
       WHERE schemaname = 'public' AND tablename IN ('policy_passages', 'products') AND indexdef LIKE '%USING hnsw%'
       ORDER BY indexname`,
    );
    console.log(indexes.rowCount ? `Vector indexes: ${indexes.rows.map((i) => `${i.indexname} (${i.size})`).join(", ")}` : "Vector indexes: none yet (0011 not applied).");

    // The question: one of the company's own passages, so the search has a real vector to use.
    const sample = await client.query<{ embedding: string; embedding_model: string }>(
      "SELECT embedding::text AS embedding, embedding_model FROM policy_passages WHERE org_id = $1 ORDER BY document_id, line LIMIT 1",
      [orgId],
    );
    if (sample.rowCount === 0) {
      console.log(`${orgId} has no passages in ${db.database}: run npm run embed for it first.`);
    } else {
      const { embedding, embedding_model } = sample.rows[0]!;
      const policyParams = [orgId, embedding, embedding_model, 3];
      const productParams = [orgId, embedding, embedding_model, 5];
      await explain(client, "search_sales_policy, as the Worker runs it:", POLICY_SEARCH_SQL, policyParams, false);
      await explain(client, "search_sales_policy, scan and sort switched off (shows the index can answer it):", POLICY_SEARCH_SQL, policyParams, true);
      await explain(client, "find_products, as the Worker runs it:", PRODUCT_SEARCH_SQL, productParams, false);
    }

    // Storage, measured: the average stored size of one passage row (vector + text + keys), and
    // the index's size per row. pg_column_size is the size on disk of one value.
    const sizes = await client.query<{ rows: number; vector_bytes: number; row_bytes: number; index_bytes: number; text_chars: number }>(
      `SELECT count(*)::int AS rows,
              coalesce(avg(pg_column_size(embedding)), 0)::float8 AS vector_bytes,
              coalesce(avg(pg_column_size(p.*)), 0)::float8 AS row_bytes,
              coalesce(avg(length(content)), 0)::float8 AS text_chars,
              coalesce((SELECT pg_relation_size(indexrelid) FROM pg_index
                        WHERE indexrelid = to_regclass('public.policy_passages_embedding_hnsw')), 0)::float8 AS index_bytes
       FROM policy_passages p`,
    );
    const s = sizes.rows[0]!;
    if (s.rows > 0) {
      const perThousandRows = s.row_bytes * 1000;
      // A tiny index is mostly its fixed pages, so per row it would look far too big: use the
      // measured figure only once there are a few thousand rows, otherwise pgvector's rule of
      // thumb for HNSW at m = 16 (about the vector's size again, plus the graph's links).
      const indexPerRow = s.rows >= 5000 && s.index_bytes ? s.index_bytes / s.rows : s.vector_bytes + 16 * 2 * 6;
      const perThousandIndex = indexPerRow * 1000;
      const tokensPerThousand = (s.text_chars / CHARS_PER_TOKEN) * 1000;
      const usd = (tokensPerThousand / 1_000_000) * USD_PER_MILLION_TOKENS;
      const neurons = (tokensPerThousand / 1_000_000) * NEURONS_PER_MILLION_TOKENS;
      console.log(`\n  Cost per thousand passages (from ${s.rows} real passages here):`);
      console.log(`    one vector: ${DIMENSIONS} numbers x 4 bytes = ${kb(DIMENSIONS * 4)} (stored: ${kb(s.vector_bytes)}); one whole row: ${kb(s.row_bytes)}`);
      console.log(`    storage: rows ${mb(perThousandRows)} + HNSW index about ${mb(perThousandIndex)} = about ${mb(perThousandRows + perThousandIndex)}`);
      console.log(`    embedding them once: about ${Math.round(tokensPerThousand).toLocaleString("en")} tokens = ${neurons.toFixed(1)} neurons = $${usd.toFixed(5)}`);
      console.log(`    (${FREE_NEURONS_PER_DAY.toLocaleString("en")} free neurons a day covers about ${Math.floor(FREE_NEURONS_PER_DAY / Math.max(neurons, 0.001)).toLocaleString("en")} thousand passages a day.)`);
      console.log(`    each question is embedded too: about 20 tokens, so a million questions is about 20 million tokens = $${(20 * USD_PER_MILLION_TOKENS).toFixed(2)}.`);
    }
  } finally {
    await client.end().catch(() => {});
  }
}
