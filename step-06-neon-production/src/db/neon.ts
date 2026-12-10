import { neon } from "@neondatabase/serverless";
import { env } from "cloudflare:workers";

// The business database: Neon Postgres, from step 05 on. (D1 stays, but only for sign-in data.)
//
// neon() sends queries to Neon over HTTPS, which a Worker can do with nothing else set up.
// DATABASE_URL is the connection string of mcp_reader, a role that can only SELECT
// (db/migrations/0005). It is a secret: .dev.vars locally, `npx cf workers secrets update DATABASE_URL`
// once deployed. It never goes in git and is never printed or logged.
//
// Two time limits: mcp_reader's statement_timeout (5 s, set in 0005) stops a slow query inside
// Postgres, and the 8 s abort below stops the Worker waiting on a request that hangs.
const REQUEST_TIMEOUT_MS = 8000;

function db() {
  return neon(env.DATABASE_URL, { fetchOptions: { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) } });
}

// Runs one fixed, parameterized query for one company. Every query that reads company data goes
// through here, never through neon() directly.
//
// Row-level security (db/migrations/0006) shows a row only when its org_id equals the setting
// app.org_id. This sets that setting and runs the query in ONE read-only transaction: Neon's HTTP
// driver sends both statements in a single request. set_config(..., true) lasts only until the
// transaction ends, so a company can never carry over into another request. With no setting,
// the policies match no rows at all.
//
// orgId always comes from the verified caller (the token), never from tool input. The queries
// keep their own `WHERE org_id = $1` too, as a second guard.
export async function forCompany<Row>(orgId: string, text: string, params: unknown[]): Promise<Row[]> {
  const sql = db();
  const [, rows] = await sql.transaction(
    [sql.query("SELECT set_config('app.org_id', $1, true)", [orgId]), sql.query(text, params)],
    { readOnly: true },
  );
  return rows as Row[];
}

// For queries that read no company data, only Postgres's own catalog (describe_schema).
export async function catalog<Row>(text: string, params: unknown[]): Promise<Row[]> {
  return (await db().query(text, params)) as Row[];
}
