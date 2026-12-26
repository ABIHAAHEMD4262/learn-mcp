-- 0014: bulk order imports (step 12, prompts 4 to 6).
--
-- bulk_import_orders splits a CSV into batches of rows and puts them on a queue. The queue delivers
-- each message AT LEAST once, so the same rows can arrive twice. Three things here make that safe:
--
-- 1. imports: one row per import. Who started it, how many rows it has, and how it ended.
-- 2. import_rows: one row per finished CSV row, saved or failed with a reason. Its primary key
--    (org_id, import_id, row_no) means a row can only finish once.
-- 3. orders.import_id and import_row: an order remembers the CSV row it came from. The unique index,
--    not the code, is what makes a second copy of the same row impossible.
--
-- An import is finished when import_rows holds total_rows rows.

CREATE TABLE public.imports (
  org_id        text        NOT NULL CHECK (org_id <> ''),
  import_id     uuid        NOT NULL,
  -- Who started it: a user ID from the verified token, never from tool input. The consumer checks
  -- again that this person may still import before it saves anything.
  created_by    text        NOT NULL CHECK (created_by <> ''),
  total_rows    integer     NOT NULL CHECK (total_rows > 0),
  -- running:  rows are still waiting on the queue
  -- finished: every row was saved or failed
  -- refused:  the person lost the right to import before it was done; the remaining rows were not saved
  -- failed:   the rows never reached the queue, so nothing was imported
  status        text        NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'finished', 'refused', 'failed')),
  status_reason text        CHECK (length(status_reason) <= 500),
  created_at    timestamptz NOT NULL DEFAULT now(),
  ended_at      timestamptz,
  PRIMARY KEY (org_id, import_id),
  -- Ended means not running, and the other way round.
  CHECK ((status = 'running') = (ended_at IS NULL))
);

CREATE TABLE public.import_rows (
  org_id    text        NOT NULL,
  import_id uuid        NOT NULL,
  -- The row's number as a spreadsheet shows it: the header is row 1, the first order is row 2.
  row_no    integer     NOT NULL CHECK (row_no > 1),
  outcome   text        NOT NULL CHECK (outcome IN ('saved', 'failed')),
  reason    text        CHECK (length(reason) <= 500),
  ended_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_no),
  FOREIGN KEY (org_id, import_id) REFERENCES public.imports (org_id, import_id),
  -- A failed row always says why.
  CHECK ((outcome = 'failed') = (reason IS NOT NULL))
);

-- Both columns are NULL for every order that wasn't imported. A unique index allows any number of
-- NULLs, but only one order per CSV row.
ALTER TABLE public.orders
  ADD COLUMN import_id uuid,
  ADD COLUMN import_row integer,
  ADD CONSTRAINT orders_import_both_or_neither CHECK ((import_id IS NULL) = (import_row IS NULL)),
  ADD CONSTRAINT orders_import_fkey FOREIGN KEY (org_id, import_id) REFERENCES public.imports (org_id, import_id);

CREATE UNIQUE INDEX orders_import_row_key ON public.orders (org_id, import_id, import_row);

-- Like every business table: row-level security forced, the tenant_rows policy from 0008, no TRUNCATE.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.imports', 'public.import_rows'] LOOP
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

-- mcp_connector already reads every new table (0007's default privileges). It may also add rows to
-- both, and change only how an import ended. It can never change a finished row, who started an
-- import, or delete anything.
GRANT INSERT ON public.imports, public.import_rows TO mcp_connector;
GRANT UPDATE (status, status_reason, ended_at) ON public.imports TO mcp_connector;
