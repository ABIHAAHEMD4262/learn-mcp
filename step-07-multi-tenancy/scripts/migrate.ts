import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "@neondatabase/serverless";
import { chooseTarget } from "./target.ts";

// Applies the numbered SQL files in db/migrations/ to one Neon branch, as the owner role:
// each file once, in number order. Run it with `npm run db:migrate`, which loads .dev.vars.
//
//   npm run db:migrate                         step-07-dev (MIGRATION_DATABASE_URL)
//   npm run db:migrate -- --target=step-07     step-07, the deployed branch, on purpose only
//   npm run db:migrate -- --dir=<folder>       step-07-dev, files from another folder (for testing
//                                              the runner with a throwaway migration)
//
// The Worker's own role (mcp_connector) can't run migrations: it can read, and only add orders.
//
// A migration that reads or changes company rows sets the company first, inside the file, with
// SELECT set_config('app.tenant_id', '<company>', true), and still filters by org_id itself:
// on Neon the owner has BYPASSRLS, so the policies (0008) don't stop it from touching every company.
//
// Why a script you run, and not the Worker: a migration changes the shape of the database, so it
// should happen once, on purpose, by you, against the branch you choose. The Worker only reads rows.
//
// Rules (book lesson 19.6):
// - A file's number sets its order: 0001_flat_sales.sql runs before 0002_first_normal_form.sql.
// - Each file runs in one transaction, so it applies completely or not at all.
// - Never edit a file that has already run; write a new one. The runner keeps a checksum of each
//   file it applied and stops if an applied file has changed since.

const FILE_NAME = /^\d{4}_[a-z0-9_]+\.sql$/;

const args = process.argv.slice(2);
const dirArg = args.find((a) => a.startsWith("--dir="));
const MIGRATIONS_DIR = dirArg ? path.resolve(dirArg.slice("--dir=".length)) : path.join(import.meta.dirname, "..", "db", "migrations");

let target;
try {
  target = chooseTarget(args.filter((a) => a !== dirArg));
  // A test folder only ever goes to the dev branch.
  if (dirArg && target.branch !== "step-07-dev") throw new Error("--dir can only be used with step-07-dev.");
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
const url = target.url;
console.log(`Branch: ${target.branch}. Folder: ${path.relative(process.cwd(), MIGRATIONS_DIR) || "."}`);

// Errors from the network can be plain events, not Error objects, so read a message where there is one.
function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error && "message" in error && error.message) return String(error.message);
  return "network error";
}

function checksum(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

// The WebSocket Client (not the one-query HTTP function the Worker uses), because a migration
// file holds several statements and runs inside BEGIN ... COMMIT on one connection.
const client = new Client(url);
// Without a listener, a dropped connection would crash the script with an unreadable event dump.
client.on("error", (error) => console.error(`Lost the connection to Neon: ${describe(error)}`));

try {
  await client.connect();
} catch (error) {
  console.error(`Could not connect to Neon (${describe(error)}). Check the connection string for ${target.branch} in .dev.vars and that the branch exists.`);
  process.exit(1);
}

try {
  // The runner's own record of what ran. `name` is the primary key: one row per file, never two.
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name       text        PRIMARY KEY,
      checksum   text        NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
  const { rows } = await client.query<{ name: string; checksum: string }>("SELECT name, checksum FROM schema_migrations");
  const applied = new Map(rows.map((row) => [row.name, row.checksum]));

  const files = (await readdir(MIGRATIONS_DIR)).filter((file) => file.endsWith(".sql")).sort();
  const badName = files.find((file) => !FILE_NAME.test(file));
  if (badName) throw new Error(`${badName}: migration files are named like 0001_flat_sales.sql (four digits, then lowercase words joined by _).`);

  let ran = 0;
  for (const file of files) {
    const text = await readFile(path.join(MIGRATIONS_DIR, file), "utf8");
    const sum = checksum(text);
    const before = applied.get(file);
    if (before !== undefined) {
      if (before !== sum) throw new Error(`${file} has changed since it was applied. Undo your edit and put the change in a new, higher-numbered file.`);
      continue;
    }
    await client.query("BEGIN");
    try {
      await client.query(text);
      await client.query("INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)", [file, sum]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw new Error(`${file} failed, and none of it was applied: ${describe(error)}`);
    }
    console.log(`applied ${file}`);
    ran++;
  }
  console.log(ran ? `Done: ${ran} migration(s) applied.` : `Up to date: ${applied.size} migration(s) were already applied.`);
} catch (error) {
  console.error(describe(error));
  process.exitCode = 1;
} finally {
  await client.end();
}
