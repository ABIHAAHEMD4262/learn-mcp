-- 0010: search by meaning with pgvector (step 08, prompt 3; book lessons 19.13 to 19.16).
--
-- Each company's sales policies are stored as one passage per numbered rule, beside an embedding:
-- 1,024 numbers from bge-m3 (@cf/baai/bge-m3 on Workers AI) that capture what the rule means.
-- A question is embedded the same way, and the nearest passages, by cosine distance (<=>), are
-- the answer, cited by document and line.
--
-- The company and the vector sit on the SAME row (lesson 19.14): with the vector in a table of
-- its own, an index picks its nearest candidates from every company before the company filter
-- runs, and the search comes back short.
--
-- Every new table follows step 07's rules: org_id in every key and foreign key, forced row-level
-- security with the tenant_rows policy from 0008, and no TRUNCATE for anyone. The runner applies
-- this file to every tenant database (neondb and stockroom_enterprise).
--
-- No vector index yet: at a few dozen passages per company an exact scan is fast. Prompt 8 adds an
-- HNSW index and checks with EXPLAIN when it is used.

-- 1. pgvector. An extension is per database, so the runner enables it in each tenant database.
CREATE EXTENSION IF NOT EXISTS vector;

-- 2. A policy document: one per company and short name ('discounts', 'returns', 'credit-terms').
CREATE TABLE policy_documents (
  org_id      text        NOT NULL CHECK (org_id <> ''),
  document_id text        NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  title       text        NOT NULL CHECK (title <> '' AND length(title) <= 200),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

-- 3. One passage per rule. line is the rule's number, so a citation reads "Discounts, line 3".
--    embedding_model records which model made the numbers: vectors from two models can't be
--    compared, so a search only looks at rows from the model it embedded the question with.
--    Deleting a document deletes its passages (add_policy_document replaces a document that way).
CREATE TABLE policy_passages (
  org_id          text         NOT NULL CHECK (org_id <> ''),
  document_id     text         NOT NULL,
  line            integer      NOT NULL CHECK (line BETWEEN 1 AND 1000),
  content         text         NOT NULL CHECK (content <> '' AND length(content) <= 2000),
  embedding       vector(1024) NOT NULL,
  embedding_model text         NOT NULL CHECK (embedding_model <> ''),
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- 4. Products get a plain description and its embedding, for find_products. The embedding stays
--    empty until `npm run embed` fills it for a company.
ALTER TABLE products
  ADD COLUMN description           text CHECK (description <> '' AND length(description) <= 500),
  ADD COLUMN description_embedding vector(1024),
  ADD COLUMN description_model     text,
  -- An embedding always says which model made it.
  ADD CONSTRAINT products_embedding_has_model
    CHECK ((description_embedding IS NULL) = (description_model IS NULL));

-- One sentence per sample product, matched by name. This deliberately updates every company's
-- copy of the sample catalog (the demo company and every seeded company), which is why it filters
-- by name and not by company: on Neon the owner bypasses row-level security. The descriptions use
-- words a customer might not ("keeps drinks hot", "cold"), so search by meaning has work to do.
UPDATE products p
SET description = d.description
FROM (VALUES
  ('Paper towels (12 pack)', 'Absorbent kitchen paper rolls for wiping spills and drying hands, twelve rolls per pack.'),
  ('Dish soap (1 L)',        'Liquid washing-up detergent for cleaning plates, pans and cutlery by hand.'),
  ('All-purpose cleaner',    'Spray cleaner for wiping counters, tables and other hard surfaces.'),
  ('Steel shelf bracket',    'Metal L-shaped bracket for mounting a wall shelf.'),
  ('Wood screws (100)',      'Box of one hundred screws for fixing timber and furniture.'),
  ('LED bulb (4 pack)',      'Energy-saving light bulbs that last for years, four per pack.'),
  ('Printer paper (ream)',   'Five hundred sheets of white A4 paper for printers and copiers.'),
  ('Ballpoint pens (12)',    'Box of twelve blue pens for writing and signing forms.'),
  ('Shipping labels (100)',  'Self-adhesive address labels for parcels and boxes being posted to customers.'),
  ('Coffee beans (1 kg)',    'Whole roasted coffee beans for grinding and brewing hot drinks.'),
  ('Cane sugar (2 kg)',      'Bag of white cane sugar for sweetening drinks and baking.'),
  ('Paper cups (50)',        'Disposable cups for serving hot drinks such as coffee and tea, fifty per sleeve.')
) AS d(name, description)
WHERE p.name = d.name;

-- 5. Row-level security, exactly as 0008: forced, one tenant_rows policy for every role, no TRUNCATE.
--    (products already has its policy from 0008; its new columns are covered by it.)
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.policy_documents', 'public.policy_passages'] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_rows ON %s FOR ALL TO PUBLIC
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, mcp_connector, neondb_owner', t);
  END LOOP;
END
$$;

-- 6. What the Worker's role may do. It can already read new tables (0007's default privileges).
--    add_policy_document replaces a document, so the connector may insert and delete documents
--    and passages, and update a document's title and date. It gets nothing new on products: their
--    embeddings are written by `npm run embed`, as the owner.
GRANT INSERT, DELETE, UPDATE (title, updated_at) ON public.policy_documents TO mcp_connector;
GRANT INSERT, DELETE ON public.policy_passages TO mcp_connector;

--    pgvector's own functions (the <=> operator runs one, cosine_distance). 0008 stopped new
--    functions from being executable by everyone, and CREATE EXTENSION above ran as the owner, so
--    without this the connector's search would fail with "permission denied for function". The
--    grant covers only functions that belong to the vector extension, and none of them is
--    SECURITY DEFINER (the privileges test checks that no such function is reachable).
DO $$
DECLARE
  f regprocedure;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure
    FROM pg_proc p
    JOIN pg_depend dep ON dep.classid = 'pg_proc'::regclass AND dep.objid = p.oid AND dep.deptype = 'e'
    JOIN pg_extension e ON e.oid = dep.refobjid AND e.extname = 'vector'
    WHERE NOT p.prosecdef
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO mcp_connector', f);
  END LOOP;
END
$$;

-- 7. The same safety net as 0006 and 0008: fail if any table with org_id lacks forced row-level
--    security or the tenant_rows policy.
DO $$
DECLARE
  missing text;
BEGIN
  SELECT string_agg(format('%I.%I', n.nspname, c.relname), ', ') INTO missing
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
  WHERE c.relkind = 'r' AND n.nspname IN ('public', 'staging')
    AND NOT (c.relrowsecurity AND c.relforcerowsecurity
             AND EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'tenant_rows'));
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'These tables have org_id but no forced tenant_rows policy: %', missing;
  END IF;
END
$$;
