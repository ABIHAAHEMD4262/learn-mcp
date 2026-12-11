-- 0008: one row-level security policy for everyone, keyed on app.tenant_id (book lessons 19.8 to 19.10).
--
-- 0006 gave every business table a company_rows policy on app.org_id, plus an owner_maintenance
-- policy that let neondb_owner see and write every company's rows. This file replaces both with a
-- single policy, tenant_rows, that applies to every role, the owner included:
--
--   USING      (org_id = current_setting('app.tenant_id', true))  which rows a query can see
--   WITH CHECK (org_id = current_setting('app.tenant_id', true))  which rows it may write
--
-- current_setting(..., true) is NULL when no company is set, and org_id = NULL is never true, so
-- a query with no company set sees nothing and can write nothing, whoever runs it. The Worker
-- sets the company with forTenant() (src/db/database.ts); the seed script and the tests set it
-- the same way, with set_config('app.tenant_id', <company>, true) inside their transaction.
--
-- It also closes three gaps from lesson 19.10:
--   - TRUNCATE ignores row-level security (it empties the whole table, every company), so no
--     role keeps the TRUNCATE privilege on a business table, not even the owner.
--   - A SECURITY DEFINER function runs as its owner, and a view that isn't security_invoker
--     reads as its owner; either could hand mcp_connector rows from every company. There are
--     none today. New functions are no longer executable by everyone by default, and the tests
--     fail if mcp_connector can reach such a function, view or materialized view.

-- 1. flat_sales.line_id is unique across ALL companies, and copies used to take max(line_id)
--    + 1. Under the new policy nobody can see every company's rows to find the max, so line_id
--    gets a sequence instead, started after the highest row that exists now (this runs before
--    the owner loses its all-companies policy below).
CREATE SEQUENCE staging.flat_sales_line_id_seq OWNED BY staging.flat_sales.line_id;
SELECT setval('staging.flat_sales_line_id_seq', COALESCE((SELECT max(line_id) FROM staging.flat_sales), 0) + 1, false);
ALTER TABLE staging.flat_sales ALTER COLUMN line_id SET DEFAULT nextval('staging.flat_sales_line_id_seq');

-- 2. The policies, and no TRUNCATE for anyone.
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
    EXECUTE format('DROP POLICY IF EXISTS company_rows ON %s', t);
    EXECUTE format('DROP POLICY IF EXISTS owner_maintenance ON %s', t);
    EXECUTE format(
      'CREATE POLICY tenant_rows ON %s FOR ALL TO PUBLIC
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, mcp_connector, neondb_owner', t);
  END LOOP;
END
$$;

-- 3. Tables a later migration creates: no TRUNCATE for the owner or the connector by default.
ALTER DEFAULT PRIVILEGES FOR ROLE neondb_owner IN SCHEMA public, staging REVOKE TRUNCATE ON TABLES FROM neondb_owner, mcp_connector;

-- 4. Functions: by default PostgreSQL lets everyone (PUBLIC) execute a new function. From now on,
--    a function the owner creates must be granted to mcp_connector by name, on purpose.
ALTER DEFAULT PRIVILEGES FOR ROLE neondb_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- 5. The same safety net as 0006: fail if any table with org_id lacks forced row-level security
--    or the tenant_rows policy.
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
