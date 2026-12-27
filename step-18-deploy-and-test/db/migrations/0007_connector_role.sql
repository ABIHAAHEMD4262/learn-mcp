-- 0007: the Worker's new database role, mcp_connector, which can read and add orders (step 06).
--
-- Two roles, two jobs:
--   neondb_owner  owns the tables and runs migrations and the seed script (MIGRATION_DATABASE_URL).
--   mcp_connector is what the Worker connects as, through Hyperdrive. It can read the sales tables
--                 and insert orders and order lines, and nothing else: it can't change the schema,
--                 can't UPDATE, DELETE or TRUNCATE, and can't skip row-level security (0006).
-- Step 05's read-only role, mcp_reader, is dropped at the end: the Worker no longer uses it, and a
-- role nobody uses is one more password that could leak. (Step 05's own branch keeps its copy.)
--
-- You create the role yourself first, once per branch, in the Neon SQL Editor, with a password
-- only you know (this file can't hold one, because it goes in git):
--   CREATE ROLE mcp_connector WITH LOGIN PASSWORD '...';
-- Create it with SQL, not in the Neon Console or API: a role made there joins neon_superuser and
-- gets BYPASSRLS, which skips every row-level security policy. A role made with SQL starts with
-- no privileges at all, and NOBYPASSRLS is the default.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mcp_connector') THEN
    RAISE EXCEPTION 'Role mcp_connector does not exist on this branch. Create it in the Neon SQL Editor first: CREATE ROLE mcp_connector WITH LOGIN PASSWORD ''...'';';
  END IF;
  IF current_user <> 'neondb_owner' THEN
    RAISE EXCEPTION 'Run migrations as neondb_owner (MIGRATION_DATABASE_URL), not as %.', current_user;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles
             WHERE rolname = 'mcp_connector' AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb)) THEN
    RAISE EXCEPTION 'mcp_connector has extra powers (superuser, BYPASSRLS, CREATEROLE or CREATEDB). Drop it and create it again with only LOGIN and a password.';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = 'mcp_connector') THEN
    RAISE EXCEPTION 'mcp_connector is a member of another role (for example neon_superuser). Create it with SQL, not in the Neon Console.';
  END IF;
END
$$;

-- The checks above stand in for `ALTER ROLE mcp_connector NOBYPASSRLS ...`: on Neon only a
-- superuser may change BYPASSRLS or SUPERUSER, and neondb_owner isn't one. A role made with SQL
-- has NOBYPASSRLS by default, so checking is enough, and test/privileges.test.ts checks again.

-- Read: the normalized tables and the flat spreadsheet's stages (compare_designs reads those).
GRANT USAGE ON SCHEMA public, staging TO mcp_connector;
GRANT SELECT ON ALL TABLES IN SCHEMA public, staging TO mcp_connector;
-- ...except the migration runner's own bookkeeping, which no tool needs.
REVOKE ALL ON public.schema_migrations FROM mcp_connector;

-- Write: only what create_order needs. New orders and their lines; no UPDATE, DELETE or TRUNCATE
-- anywhere. The IDs come from identity columns, which need no extra privilege.
GRANT INSERT ON public.orders, public.order_items TO mcp_connector;

-- Tables the owner creates in later migrations can be read without a GRANT in each file.
-- Writing to them still needs its own GRANT, on purpose.
ALTER DEFAULT PRIVILEGES FOR ROLE neondb_owner IN SCHEMA public, staging GRANT SELECT ON TABLES TO mcp_connector;

-- Any one statement stops after 5 seconds, so a slow query can't hold a pooled connection.
ALTER ROLE mcp_connector SET statement_timeout = '5s';

-- Retire mcp_reader on this branch: take back every grant 0005 gave it, then drop the role.
-- (Each grant is revoked by name: DROP OWNED would need neondb_owner to hold mcp_reader's own
-- rights, which it doesn't on Neon.)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mcp_reader') THEN
    ALTER DEFAULT PRIVILEGES FOR ROLE neondb_owner IN SCHEMA public, staging REVOKE SELECT ON TABLES FROM mcp_reader;
    REVOKE ALL ON ALL TABLES IN SCHEMA public, staging FROM mcp_reader;
    REVOKE ALL ON SCHEMA public, staging FROM mcp_reader;
    DROP ROLE mcp_reader;
  END IF;
END
$$;
