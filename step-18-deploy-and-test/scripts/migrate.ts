import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "@neondatabase/serverless";
import { TENANT_DATABASES, withDatabase } from "../tenant-databases.ts";
import { chooseTarget } from "./target.ts";

// Applies the numbered SQL files in db/migrations/ to EVERY tenant database on one Neon branch
// (tenant-databases.ts: the shared database and each dedicated company's database), as the owner
// role: each file once per database, in number order. Run it with `npm run db:migrate`, which
// loads .dev.vars.
//
//   npm run db:migrate                         every tenant database on step-18-dev
//   npm run db:migrate -- --target=staging     every tenant database on step-18-staging (or --target=production)
//   npm run db:migrate -- --dir=<folder>       the shared database on step-18-dev only, files from
//                                              another folder (for testing the runner)
//
// One run reaches every database, so no dedicated company's database can be left a migration
// behind (book lesson 19.6, step 7 practice question 6). It stops at the first failure and says
// which database failed; the databases before it keep what they applied, and running it again
// carries on from where it stopped.
//
// The Worker's own role (mcp_connector) can't run migrations: it can read, and only add orders.
//
// A migration that reads or changes company rows sets the company first, inside the file, with
// SELECT set_config('app.tenant_id', '<company>', true), and still filters by org_id itself:
// on Neon the owner has BYPASSRLS, so the policies (0008) don't stop it from touching every company.
//
// Rules (book lesson 19.6):
// - A file's number sets its order: 0001_flat_sales.sql runs before 0002_first_normal_form.sql.
// - Each file runs in one transaction, so it applies completely or not at all.
// - Never edit a file that has already run; write a new one. The runner keeps a checksum of each
//   file it applied and stops if an applied file has changed since.

const FILE_NAME = /^\d{4}_[a-z0-9_]+\.sql$/;

// 0005 grants step 5's read-only role, mcp_reader, and refuses to run if it doesn't exist; 0007
// then drops it. On an existing database that history has already run. A NEW tenant database
// replays it from 0001, after mcp_reader is gone from the branch, so the runner creates it again
// for that replay only: with NOLOGIN, so nobody can ever sign in as it, and 0007 drops it again a
// few files later. Roles belong to the whole branch, so this is checked against the branch.
const REPLAY_ROLE_FILE = "0005_read_only_role.sql";

const args = process.argv.slice(2);
const dirArg = args.find((a) => a.startsWith("--dir="));
const MIGRATIONS_DIR = dirArg ? path.resolve(dirArg.slice("--dir=".length)) : path.join(import.meta.dirname, "..", "db", "migrations");

let target;
try {
  target = chooseTarget(args.filter((a) => a !== dirArg));
  // A test folder only ever goes to the dev branch, and only to its shared database.
  if (dirArg && target.branch !== "step-18-dev") throw new Error("--dir can only be used with step-18-dev.");
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
const branch = target.branch;
const url = target.url;
const databases = dirArg ? TENANT_DATABASES.filter((db) => db.tier === "shared") : TENANT_DATABASES;
console.log(`Branch: ${branch}. Folder: ${path.relative(process.cwd(), MIGRATIONS_DIR) || "."}`);
console.log(`Databases: ${databases.map((db) => db.database).join(", ")}`);

// Errors from the network can be plain events, not Error objects, so read a message where there is one.
function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error && "message" in error && error.message) return String(error.message);
  return "network error";
}

function checksum(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

// Every migration file, checked for its name, in order.
async function migrationFiles(): Promise<string[]> {
  const files = (await readdir(MIGRATIONS_DIR)).filter((file) => file.endsWith(".sql")).sort();
  const badName = files.find((file) => !FILE_NAME.test(file));
  if (badName) throw new Error(`${badName}: migration files are named like 0001_flat_sales.sql (four digits, then lowercase words joined by _).`);
  return files;
}

// Applies every pending file to one database. Returns how many ran.
async function migrate(url: string, database: string, files: string[]): Promise<number> {
  // The WebSocket Client (not the one-query HTTP function the Worker uses), because a migration
  // file holds several statements and runs inside BEGIN ... COMMIT on one connection.
  const client = new Client(url);
  // Without a listener, a dropped connection would crash the script with an unreadable event dump.
  client.on("error", (error) => console.error(`Lost the connection to Neon: ${describe(error)}`));
  try {
    await client.connect();
  } catch (error) {
    throw new Error(
      `Could not connect to database ${database} on ${branch} (${describe(error)}). Check that the database exists on that branch (Neon console > Databases) and the connection string in .dev.vars.`,
    );
  }

  try {
    // The runner's own record of what ran, kept in each database. `name` is the primary key.
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name       text        PRIMARY KEY,
        checksum   text        NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    const { rows } = await client.query<{ name: string; checksum: string }>("SELECT name, checksum FROM schema_migrations");
    const applied = new Map(rows.map((row) => [row.name, row.checksum]));

    let ran = 0;
    for (const file of files) {
      const text = await readFile(path.join(MIGRATIONS_DIR, file), "utf8");
      const sum = checksum(text);
      const before = applied.get(file);
      if (before !== undefined) {
        if (before !== sum) throw new Error(`${database}: ${file} has changed since it was applied. Undo your edit and put the change in a new, higher-numbered file.`);
        continue;
      }
      await client.query("BEGIN");
      try {
        if (file === REPLAY_ROLE_FILE) {
          const { rows: existing } = await client.query("SELECT 1 FROM pg_roles WHERE rolname = 'mcp_reader'");
          if (existing.length === 0) {
            await client.query("CREATE ROLE mcp_reader NOLOGIN");
            console.log(`${database}: re-created mcp_reader (NOLOGIN) to replay ${file}; 0007 drops it again`);
          }
        }
        await client.query(text);
        await client.query("INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)", [file, sum]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`${database}: ${file} failed, and none of it was applied: ${describe(error)}`);
      }
      console.log(`${database}: applied ${file}`);
      ran++;
    }
    console.log(ran ? `${database}: done, ${ran} migration(s) applied.` : `${database}: up to date, ${applied.size} migration(s) already applied.`);
    return ran;
  } finally {
    await client.end();
  }
}

try {
  const files = await migrationFiles();
  for (const db of databases) {
    await migrate(withDatabase(url, db.database), db.database, files);
  }
  console.log(`All ${databases.length} tenant database(s) on ${branch} are up to date.`);
} catch (error) {
  console.error(describe(error));
  process.exitCode = 1;
}
