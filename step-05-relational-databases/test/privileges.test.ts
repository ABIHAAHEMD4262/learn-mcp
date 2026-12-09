import { neon } from "@neondatabase/serverless";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// What mcp_reader, the Worker's database role, may and may not do (db/migrations/0005).
//
// Runs against step-05-dev. The owner creates a throwaway table with one row, the way a later
// migration would, and the reader must be able to read it (the default privileges cover new
// tables) but not change it or create anything. The table is dropped at the end.
//
// The write attempts run in a READ WRITE transaction on purpose. mcp_reader's sessions are
// read-only by default, which would refuse a write anyway. Turning that off for the test proves
// the second lock too: even in a writable transaction, Postgres says "permission denied" (42501).

const TABLE = `zz_privilege_check_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
const PERMISSION_DENIED = "42501";

const owner = () => neon(env.MIGRATION_DATABASE_URL);
const reader = () => neon(env.DATABASE_URL);

// One statement as mcp_reader, inside a transaction that is allowed to write.
async function asReaderWritable(statement: string): Promise<unknown> {
  const sql = reader();
  return sql.transaction([sql.query("SET TRANSACTION READ WRITE"), sql.query(statement)]);
}

beforeAll(async () => {
  if (!env.DATABASE_URL || !env.MIGRATION_DATABASE_URL) {
    throw new Error("These tests need DATABASE_URL (mcp_reader) and MIGRATION_DATABASE_URL (owner) for step-05-dev in .dev.vars.");
  }
  // The table name is made here, by the test, from letters and digits only.
  const sql = owner();
  await sql.query(`CREATE TABLE public.${TABLE} (id int PRIMARY KEY, note text)`);
  await sql.query(`INSERT INTO public.${TABLE} VALUES (1, 'made by the owner')`);
});

afterAll(async () => {
  if (env.MIGRATION_DATABASE_URL) await owner().query(`DROP TABLE IF EXISTS public.${TABLE}`);
});

describe("mcp_reader", () => {
  it("is an ordinary role: not a superuser, can't skip row-level security, owns no tables", async () => {
    const [me] = await reader().query(`
      SELECT current_user AS name, r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb,
             (SELECT count(*)::int FROM pg_tables WHERE tableowner = current_user) AS tables_owned,
             (SELECT count(*)::int FROM pg_auth_members m WHERE m.member = r.oid) AS member_of
      FROM pg_roles r WHERE r.rolname = current_user`);
    expect(me).toEqual({
      name: "mcp_reader",
      rolsuper: false,
      rolbypassrls: false,
      rolcreaterole: false,
      rolcreatedb: false,
      tables_owned: 0,
      member_of: 0,
    });
  });

  it("is read-only and has a 5 second statement timeout in every session", async () => {
    const [settings] = await reader().query(
      "SELECT current_setting('default_transaction_read_only') AS read_only, current_setting('statement_timeout') AS timeout",
    );
    expect(settings).toEqual({ read_only: "on", timeout: "5s" });
  });

  it("can read a table the owner created after 0005 ran", async () => {
    expect(await reader().query(`SELECT id, note FROM public.${TABLE}`)).toEqual([{ id: 1, note: "made by the owner" }]);
  });

  it.each([
    ["INSERT", `INSERT INTO public.${TABLE} VALUES (2, 'reader')`],
    ["UPDATE", `UPDATE public.${TABLE} SET note = 'reader'`],
    ["DELETE", `DELETE FROM public.${TABLE}`],
    ["TRUNCATE", `TRUNCATE public.${TABLE}`],
    ["CREATE TABLE", "CREATE TABLE public.zz_reader_made (id int)"],
    ["CREATE TABLE in staging", "CREATE TABLE staging.zz_reader_made (id int)"],
    ["CREATE SCHEMA", "CREATE SCHEMA zz_reader_schema"],
    ["CREATE TEMP TABLE", "CREATE TEMP TABLE zz_reader_temp (id int)"],
    ["read schema_migrations", "SELECT * FROM public.schema_migrations"],
  ])("can't %s", async (_, statement) => {
    await expect(asReaderWritable(statement)).rejects.toMatchObject({ code: PERMISSION_DENIED });
  });

  it("still can't write in its normal read-only session", async () => {
    await expect(reader().query(`DELETE FROM public.${TABLE}`)).rejects.toMatchObject({
      code: expect.stringMatching(/^(25006|42501)$/), // read-only transaction, or permission denied
    });
    // And the owner's row is still there.
    expect(await owner().query(`SELECT count(*)::int AS n FROM public.${TABLE}`)).toEqual([{ n: 1 }]);
  });
});
