-- 0011: HNSW indexes for search by meaning (step 08, prompt 8).
--
-- Without an index, a search compares the question with EVERY passage of the company (an exact
-- scan, "Seq Scan" in EXPLAIN). At a few dozen passages that takes well under a millisecond, and
-- Postgres keeps choosing the scan even with these indexes in place: `npm run db:explain` shows
-- that. The index starts to matter at tens of thousands of rows in a table, when an exact scan has
-- to read megabytes of vectors for every question.
--
-- HNSW is a graph of the vectors: a search walks from neighbour to neighbour towards the question
-- and reads only a small part of the table. It is approximate: it can, rarely, miss a passage an
-- exact scan would find. The retrieval eval (npm run eval:retrieval) is how we'd notice.
--
-- vector_cosine_ops makes the index answer ORDER BY embedding <=> question, the cosine distance
-- the search queries use (src/search/queries.ts). An index built for another distance would be
-- ignored. Rows with no embedding (a product not embedded yet) are simply not in the index.
--
-- The company filter: one index holds every company's vectors (the company and the vector are on
-- the same row, 0010). The index hands back its nearest candidates and Postgres then drops other
-- companies' rows, which could leave a company with fewer than three results. forTenant() turns on
-- pgvector's iterative scan (hnsw.iterative_scan = strict_order) so the index keeps searching until
-- the company has enough rows (src/db/database.ts, test/vector-index.test.ts).
--
-- The default build settings (m = 16, ef_construction = 64) are fine at this size. The runner
-- applies each file in a transaction, so this is a plain CREATE INDEX, which briefly blocks writes
-- to the table while it builds: instant here. On a big live table you'd build it with
-- CREATE INDEX CONCURRENTLY, which can't run inside a transaction, outside the runner.

CREATE INDEX policy_passages_embedding_hnsw
  ON policy_passages USING hnsw (embedding vector_cosine_ops);

CREATE INDEX products_description_embedding_hnsw
  ON products USING hnsw (description_embedding vector_cosine_ops);
