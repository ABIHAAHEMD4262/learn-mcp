-- 0006: row-level security (RLS) on every table that holds company data.
--
-- Every query already says WHERE org_id = $1. RLS adds a second lock that lives in the database:
-- Postgres itself hides every row whose org_id isn't the current company, even from a query
-- that forgot the WHERE.
--
-- How the current company is set: the Worker's forCompany() helper (src/db/neon.ts) runs
--   SELECT set_config('app.org_id', <company from the verified token>, true)
-- and then the query, in one transaction. The `true` makes the setting last only until that
-- transaction ends. current_setting('app.org_id', true) returns NULL when nothing was set, and
-- org_id = NULL is never true, so a query with no company sees no rows at all.
--
-- ENABLE turns RLS on. FORCE applies it to the tables' owner as well. mcp_reader is not the
-- owner, not a superuser and has no BYPASSRLS (0005 checks all three), so it can never skip it.
--
-- USING decides which rows a query can see; WITH CHECK decides which rows an INSERT or UPDATE
-- may write. mcp_reader can't write at all (0005), so WITH CHECK is a second guard.
--
-- One exception, written out so it isn't hidden: the owner, neondb_owner, gets a policy that
-- lets it see every company's rows. Migrations and `npm run db:seed` connect as the owner, and
-- the seed copies the demo company's rows into another company in one statement, which needs
-- both. The Worker never connects as the owner.

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'public.categories', 'public.customers', 'public.products', 'public.orders', 'public.order_items',
    'staging.flat_sales', 'staging.sales_1nf', 'staging.orders_2nf', 'staging.order_lines_2nf'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY company_rows ON %s FOR ALL TO PUBLIC
         USING (org_id = current_setting(''app.org_id'', true))
         WITH CHECK (org_id = current_setting(''app.org_id'', true))', t);
    EXECUTE format(
      'CREATE POLICY owner_maintenance ON %s FOR ALL TO neondb_owner USING (true) WITH CHECK (true)', t);
  END LOOP;
END
$$;

-- A table added later with an org_id column but no RLS would be an easy mistake, so this file
-- also fails if any table with org_id is left out above (tests check the same on every run).
DO $$
DECLARE
  missing text;
BEGIN
  SELECT string_agg(format('%I.%I', c.table_schema, c.table_name), ', ') INTO missing
  FROM information_schema.columns c
  JOIN pg_class cl ON cl.relname = c.table_name
  JOIN pg_namespace n ON n.oid = cl.relnamespace AND n.nspname = c.table_schema
  WHERE c.column_name = 'org_id' AND c.table_schema IN ('public', 'staging')
    AND NOT (cl.relrowsecurity AND cl.relforcerowsecurity);
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'These tables have org_id but no forced row-level security: %', missing;
  END IF;
END
$$;
