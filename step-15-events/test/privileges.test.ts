import { neon } from "@neondatabase/serverless";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// What mcp_connector, the Worker's database role, may and may not do (db/migrations/0007).
//
// Runs against step-15-dev. The owner creates a throwaway table with one row, the way a later
// migration would. The connector must be able to read it (the default privileges cover new
// tables) but not change it, empty it or create anything. The table is dropped at the end.
// Writes the connector IS allowed (new orders and order lines) are tested through create_order.

const TABLE = `zz_privilege_check_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
const PERMISSION_DENIED = "42501";
const BUSINESS_TABLES = ["categories", "customers", "products", "orders", "order_items", "company_settings", "company_playbook", "policy_documents", "policy_passages", "imports", "import_rows", "reports", "event_outbox"];

const owner = () => neon(env.MIGRATION_DATABASE_URL);
const connector = () => neon(env.CONNECTOR_DATABASE_URL);

beforeAll(async () => {
  if (!env.CONNECTOR_DATABASE_URL || !env.MIGRATION_DATABASE_URL) {
    throw new Error("These tests need CONNECTOR_DATABASE_URL (mcp_connector) and MIGRATION_DATABASE_URL (owner) for step-15-dev in .dev.vars.");
  }
  // The table name is made here, by the test, from letters and digits only.
  const sql = owner();
  await sql.query(`CREATE TABLE public.${TABLE} (id int PRIMARY KEY, note text)`);
  await sql.query(`INSERT INTO public.${TABLE} VALUES (1, 'made by the owner')`);
});

afterAll(async () => {
  if (env.MIGRATION_DATABASE_URL) await owner().query(`DROP TABLE IF EXISTS public.${TABLE}`);
});

describe("mcp_connector", () => {
  it("can't skip row-level security: rolbypassrls is false", async () => {
    // The one check that matters most, on its own so its failure message is unmistakable.
    // A role made in the Neon Console joins neon_superuser and would fail here.
    const [me] = await connector().query("SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user");
    expect(me).toEqual({ rolbypassrls: false });
  });

  it("is an ordinary role: not a superuser, can't create roles or databases, owns no tables, in no other role", async () => {
    const [me] = await connector().query(`
      SELECT current_user AS name, r.rolsuper, r.rolcreaterole, r.rolcreatedb,
             (SELECT count(*)::int FROM pg_tables WHERE tableowner = current_user) AS tables_owned,
             (SELECT count(*)::int FROM pg_auth_members m WHERE m.member = r.oid) AS member_of
      FROM pg_roles r WHERE r.rolname = current_user`);
    expect(me).toEqual({ name: "mcp_connector", rolsuper: false, rolcreaterole: false, rolcreatedb: false, tables_owned: 0, member_of: 0 });
  });

  it("has a 5 second statement timeout", async () => {
    expect(await connector().query("SELECT current_setting('statement_timeout') AS timeout")).toEqual([{ timeout: "5s" }]);
  });

  it("may read every business table, insert only orders, order lines and company settings, and never update a whole table, delete or truncate", async () => {
    const rows = await connector().query(
      `SELECT t AS table_name,
              has_table_privilege(current_user, t, 'SELECT')   AS can_select,
              has_table_privilege(current_user, t, 'INSERT')   AS can_insert,
              has_table_privilege(current_user, t, 'UPDATE')   AS can_update,
              has_table_privilege(current_user, t, 'DELETE')   AS can_delete,
              has_table_privilege(current_user, t, 'TRUNCATE') AS can_truncate
       FROM unnest($1::text[]) AS t ORDER BY t`,
      [BUSINESS_TABLES],
    );
    const writable = new Set(["orders", "order_items", "company_settings", "company_playbook", "policy_documents", "policy_passages", "imports", "import_rows", "reports", "event_outbox"]);
    // add_policy_document (0010) replaces a document by deleting its old version.
    const deletable = new Set(["policy_documents", "policy_passages"]);
    expect(rows).toEqual(
      [...BUSINESS_TABLES].sort().map((t) => ({
        table_name: t,
        can_select: true,
        can_insert: writable.has(t),
        can_update: false,
        can_delete: deletable.has(t),
        can_truncate: false,
      })),
    );
  });

  it("may change company settings columns, but never a row's org_id (0009)", async () => {
    const [row] = await connector().query(
      `SELECT has_column_privilege(current_user, 'public.company_settings', 'currency', 'UPDATE') AS currency,
              has_column_privilege(current_user, 'public.company_settings', 'sales_threshold', 'UPDATE') AS threshold,
              has_column_privilege(current_user, 'public.company_settings', 'org_id', 'UPDATE') AS org_id`,
    );
    expect(row).toEqual({ currency: true, threshold: true, org_id: false });
  });

  it("may change only how an import ended, never who started it, its size or a finished row (0014)", async () => {
    const [row] = await connector().query(
      `SELECT has_column_privilege(current_user, 'public.imports', 'status', 'UPDATE') AS status,
              has_column_privilege(current_user, 'public.imports', 'org_id', 'UPDATE') AS org_id,
              has_column_privilege(current_user, 'public.imports', 'created_by', 'UPDATE') AS created_by,
              has_column_privilege(current_user, 'public.imports', 'total_rows', 'UPDATE') AS total_rows,
              has_any_column_privilege(current_user, 'public.import_rows', 'UPDATE') AS finished_rows`,
    );
    expect(row).toEqual({ status: true, org_id: false, created_by: false, total_rows: false, finished_rows: false });
  });

  it("may record how a report goes, but never whose it is or which months (0015, 0016)", async () => {
    const [row] = await connector().query(
      `SELECT has_column_privilege(current_user, 'public.reports', 'status', 'UPDATE') AS status,
              has_column_privilege(current_user, 'public.reports', 'org_id', 'UPDATE') AS org_id,
              has_column_privilege(current_user, 'public.reports', 'created_by', 'UPDATE') AS created_by,
              has_column_privilege(current_user, 'public.reports', 'report_year', 'UPDATE') AS report_year,
              has_column_privilege(current_user, 'public.reports', 'period_from', 'UPDATE') AS period_from`,
    );
    expect(row).toEqual({ status: true, org_id: false, created_by: false, report_year: false, period_from: false });
  });

  it("can use pgvector's cosine distance, <=> (0010 grants the extension's functions)", async () => {
    const [row] = await connector().query(`SELECT '[1,0]'::vector <=> '[0,1]'::vector AS distance`);
    expect(Number(row!.distance)).toBeCloseTo(1);
  });

  it("may change a policy document's title and date, but never its org_id (0010)", async () => {
    const [row] = await connector().query(
      `SELECT has_column_privilege(current_user, 'public.policy_documents', 'title', 'UPDATE') AS title,
              has_column_privilege(current_user, 'public.policy_documents', 'org_id', 'UPDATE') AS org_id,
              has_column_privilege(current_user, 'public.policy_passages', 'org_id', 'UPDATE') AS passage_org_id`,
    );
    expect(row).toEqual({ title: true, org_id: false, passage_org_id: false });
  });

  it("can read a table the owner created after 0007 ran", async () => {
    expect(await connector().query(`SELECT id, note FROM public.${TABLE}`)).toEqual([{ id: 1, note: "made by the owner" }]);
  });

  it.each([
    ["INSERT into a new table", `INSERT INTO public.${TABLE} VALUES (2, 'connector')`],
    ["UPDATE", `UPDATE public.${TABLE} SET note = 'connector'`],
    ["DELETE", `DELETE FROM public.${TABLE}`],
    ["TRUNCATE", `TRUNCATE public.${TABLE}`],
    ["TRUNCATE orders", "TRUNCATE public.orders"],
    ["ALTER a business table", "ALTER TABLE public.orders ADD COLUMN zz_connector int"],
    ["DROP a business table", "DROP TABLE public.order_items"],
    ["CREATE TABLE", "CREATE TABLE public.zz_connector_made (id int)"],
    ["CREATE TABLE in staging", "CREATE TABLE staging.zz_connector_made (id int)"],
    ["CREATE SCHEMA", "CREATE SCHEMA zz_connector_schema"],
    ["CREATE TEMP TABLE", "CREATE TEMP TABLE zz_connector_temp (id int)"],
    ["read schema_migrations", "SELECT * FROM public.schema_migrations"],
    ["turn off row-level security", "ALTER TABLE public.orders DISABLE ROW LEVEL SECURITY"],
  ])("can't %s", async (_, statement) => {
    await expect(connector().query(statement)).rejects.toMatchObject({
      // Postgres reports both "permission denied" and "must be owner" as 42501.
      code: PERMISSION_DENIED,
    });
  });

  it("step 05's mcp_reader is gone from this branch", async () => {
    expect(await owner().query("SELECT count(*)::int AS n FROM pg_roles WHERE rolname = 'mcp_reader'")).toEqual([{ n: 0 }]);
  });
});

// The gaps row-level security leaves open (book lesson 19.10), closed in db/migrations/0008.
describe("ways around row-level security", () => {
  const COMPANY_TABLES = [
    "public.categories", "public.customers", "public.products", "public.orders", "public.order_items",
    "staging.flat_sales", "staging.sales_1nf", "staging.orders_2nf", "staging.order_lines_2nf",
  ];

  it("nobody may TRUNCATE a company table, not even the owner: TRUNCATE ignores row-level security", async () => {
    // Asked of the catalog, never tried: a TRUNCATE that worked would empty every company's rows.
    const rows = await owner().query(
      `SELECT t AS table_name, r AS role FROM unnest($1::text[]) t, unnest(ARRAY['mcp_connector', 'neondb_owner']) r
       WHERE has_table_privilege(r, t, 'TRUNCATE')`,
      [COMPANY_TABLES],
    );
    expect(rows).toEqual([]);
  });

  it("mcp_connector can run no SECURITY DEFINER function (it would run as its owner, past the policies)", async () => {
    const rows = await connector().query(`
      SELECT p.oid::regprocedure::text AS fn
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND has_function_privilege('mcp_connector', p.oid, 'EXECUTE')`);
    expect(rows).toEqual([]);
  });

  it("mcp_connector can read no view that runs as its owner, and no materialized view (neither obeys the policies)", async () => {
    const rows = await connector().query(`
      SELECT n.nspname || '.' || c.relname AS name, c.relkind AS kind
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname IN ('public', 'staging')
        AND (c.relkind = 'm'
             OR (c.relkind = 'v' AND NOT COALESCE('security_invoker=true' = ANY (c.reloptions), false)
                                 AND NOT COALESCE('security_invoker=on' = ANY (c.reloptions), false)))
        AND has_table_privilege('mcp_connector', c.oid, 'SELECT')`);
    expect(rows).toEqual([]);
  });

  it("a function the owner creates later is not executable by everyone", async () => {
    const [row] = await owner().query(
      `SELECT count(*)::int AS n FROM pg_default_acl d
       WHERE d.defaclrole = 'neondb_owner'::regrole AND d.defaclobjtype = 'f' AND d.defaclnamespace = 0
         AND NOT EXISTS (SELECT 1 FROM aclexplode(d.defaclacl) a WHERE a.grantee = 0)`,
    );
    expect(row).toEqual({ n: 1 });
  });
});
