-- 0005: the Worker's own database role, mcp_reader, which can only read.
--
-- The deployed Worker connects as mcp_reader (DATABASE_URL). Migrations and the seed script
-- connect as the owner, neondb_owner (MIGRATION_DATABASE_URL). So even a bug in a tool can't
-- change or delete data: Postgres itself refuses.
--
-- You create the role yourself first, once per branch, in the Neon SQL Editor, with a password
-- only you know (this file can't hold one, because it goes in git):
--   CREATE ROLE mcp_reader WITH LOGIN PASSWORD '...';
-- Create it with SQL, not in the Neon Console: Console roles join neon_superuser, which can
-- write to every table. A role made with SQL starts with no privileges at all.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mcp_reader') THEN
    RAISE EXCEPTION 'Role mcp_reader does not exist on this branch. Create it in the Neon SQL Editor first: CREATE ROLE mcp_reader WITH LOGIN PASSWORD ''...'';';
  END IF;
  IF current_user <> 'neondb_owner' THEN
    RAISE EXCEPTION 'Run migrations as neondb_owner (MIGRATION_DATABASE_URL), not as %.', current_user;
  END IF;
  -- The role must be an ordinary one: no superuser, no skipping row-level security (0006),
  -- no creating roles or databases, and not a member of any other role.
  IF EXISTS (SELECT 1 FROM pg_roles
             WHERE rolname = 'mcp_reader' AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb)) THEN
    RAISE EXCEPTION 'mcp_reader has extra powers (superuser, BYPASSRLS, CREATEROLE or CREATEDB). Drop it and create it again with only LOGIN and a password.';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = 'mcp_reader') THEN
    RAISE EXCEPTION 'mcp_reader is a member of another role (for example neon_superuser). Create it with SQL, not in the Neon Console.';
  END IF;
END
$$;

-- Read the tables that exist now: the normalized tables and the flat spreadsheet's stages.
GRANT USAGE ON SCHEMA public, staging TO mcp_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA public, staging TO mcp_reader;
-- ...except the migration runner's own bookkeeping, which no tool needs.
REVOKE ALL ON public.schema_migrations FROM mcp_reader;

-- And tables the owner creates later, in later migrations, without a GRANT in each file.
ALTER DEFAULT PRIVILEGES FOR ROLE neondb_owner IN SCHEMA public, staging GRANT SELECT ON TABLES TO mcp_reader;

-- Nobody but the owner may create anything: no tables in either schema, no new schemas, and no
-- temporary tables. (PUBLIC means every role, mcp_reader included.)
REVOKE CREATE ON SCHEMA public, staging FROM PUBLIC;
DO $$
BEGIN
  EXECUTE format('REVOKE CREATE, TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
END
$$;

-- Every session as mcp_reader is read-only, and any one statement stops after 5 seconds.
ALTER ROLE mcp_reader SET default_transaction_read_only = on;
ALTER ROLE mcp_reader SET statement_timeout = '5s';
