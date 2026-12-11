import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { neon } from "@neondatabase/serverless";
import { TENANT_DATABASES } from "../tenant-databases.ts";
import { chooseTarget } from "./target.ts";

// Gives mcp_connector (db/migrations/0007) a new random password on one branch, so nobody has to
// type, copy or paste it, and it never appears in a chat. You run this yourself, in your own
// terminal; Claude doesn't.
//
//   npm run db:connector-password                      step-07-dev: also writes the new password
//                                                      into CONNECTOR_DATABASE_URL in .dev.vars
//   npm run db:connector-password -- --target=step-07  step-07: prints, in your terminal only, the
//                                                      `npx cf hyperdrive create` command with it
//
// It connects as the owner (MIGRATION_DATABASE_URL or STEP07_MIGRATION_DATABASE_URL), which may
// set mcp_connector's password because the owner created that role.

const target = chooseTarget(process.argv.slice(2));

// Letters and digits only, so the password needs no escaping in SQL or in a connection string.
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
const password = Array.from(randomBytes(32), (b) => ALPHABET[b % ALPHABET.length]).join("");

// ALTER ROLE can't take a $1 parameter for the password, so it is written into the statement.
// That is safe here only because the password is made above from ALPHABET, never from input.
const sql = neon(target.url);
try {
  await sql.query(`ALTER ROLE mcp_connector WITH PASSWORD '${password}'`);
} catch (error) {
  const reason = error instanceof Error ? error.message : String(error);
  console.error(`Could not set the password on ${target.branch}: ${reason}`);
  console.error("Has migration 0007 run there, and does mcp_connector exist on that branch?");
  process.exit(1);
}

// The branch's direct host (no "-pooler"): Hyperdrive does the pooling itself.
const owner = new URL(target.url);
const host = owner.hostname.replace(/^([^.]+)-pooler\./, "$1.");
const database = owner.pathname.slice(1) || "neondb";

if (target.branch === "step-07-dev") {
  const file = ".dev.vars";
  const local = `postgresql://mcp_connector:${password}@${host}/${database}?sslmode=require`;
  const text = readFileSync(file, "utf8");
  const line = `CONNECTOR_DATABASE_URL=${local}`;
  const updated = /^CONNECTOR_DATABASE_URL=.*$/m.test(text)
    ? text.replace(/^CONNECTOR_DATABASE_URL=.*$/m, line)
    : `${text.trimEnd()}\n${line}\n`;
  writeFileSync(file, updated);
  console.log("Done: mcp_connector has a new password on step-07-dev, and CONNECTOR_DATABASE_URL in .dev.vars uses it.");
} else {
  console.log("Done: mcp_connector has a new password on step-07.");
  console.log("Now create the Hyperdrive configs: copy each command below and run it in this terminal.");
  console.log("Don't paste them into a chat or a file: they contain the password.\n");
  // One Hyperdrive config per tenant database (tenant-databases.ts). They share the branch, its
  // host and mcp_connector's password; only the database name differs. Turn query caching off on
  // each one afterwards (see cloudflare.config.ts).
  for (const db of TENANT_DATABASES) {
    const name = db.tier === "shared" ? "learn-mcp-step-07-db" : `learn-mcp-step-07-${db.tier}-db`;
    console.log(`# ${db.binding} (database ${db.database})`);
    console.log(
      `npx cf hyperdrive create --name ${name} --origin-scheme postgres --origin-host ${host} ` +
        `--origin-port 5432 --origin-database ${db.database} --origin-user mcp_connector --origin-password ${password}\n`,
    );
  }
}
