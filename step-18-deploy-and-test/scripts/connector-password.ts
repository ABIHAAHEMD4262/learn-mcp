import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { neon } from "@neondatabase/serverless";
import { TENANT_DATABASES } from "../tenant-databases.ts";
import { chooseTarget } from "./target.ts";

// Gives mcp_connector (db/migrations/0007) a new random password on one branch, so nobody has to
// type, copy or paste it, and it never appears in a chat. You run this yourself, in your own
// terminal; Claude doesn't.
//
//   npm run db:connector-password                      step-18-dev: also writes the new password
//                                                      into CONNECTOR_DATABASE_URL in .dev.vars
//   npm run db:connector-password -- --target=staging  step-18-staging (or --target=production): also puts
//                                                      the new password into that environment's Hyperdrive
//                                                      configs (creating any missing)
//
// It connects as the owner (scripts/target.ts says with which string), which may
// set mcp_connector's password because the owner created that role.

const target = chooseTarget(process.argv.slice(2));

// Letters and digits only, so the password needs no escaping in SQL or in a connection string.
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
const password = Array.from(randomBytes(32), (b) => ALPHABET[b % ALPHABET.length]).join("");

// ALTER ROLE can't take a $1 parameter for the password, so it is written into the statement.
// That is safe here only because the password is made above from ALPHABET, never from input.
// LOGIN, because a role made without it can't sign in, whatever its password is.
const sql = neon(target.url);
try {
  await sql.query(`ALTER ROLE mcp_connector WITH LOGIN PASSWORD '${password}'`);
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

if (target.environment === "dev") {
  const file = ".dev.vars";
  const local = `postgresql://mcp_connector:${password}@${host}/${database}?sslmode=require`;
  const text = readFileSync(file, "utf8");
  const line = `CONNECTOR_DATABASE_URL=${local}`;
  const updated = /^CONNECTOR_DATABASE_URL=.*$/m.test(text)
    ? text.replace(/^CONNECTOR_DATABASE_URL=.*$/m, line)
    : `${text.trimEnd()}\n${line}\n`;
  writeFileSync(file, updated);
  console.log("Done: mcp_connector has a new password on step-18-dev, and CONNECTOR_DATABASE_URL in .dev.vars uses it.");
} else {
  console.log(`Done: mcp_connector has a new password on ${target.branch}.`);
  // One Hyperdrive config per tenant database (tenant-databases.ts). They share the branch, its host
  // and mcp_connector's password; only the database name differs. A new password breaks every
  // config that still has the old one, so this script puts it into ALL of them at once: it updates
  // a config that exists and creates one that doesn't, always with query caching off. Nothing is
  // copied or pasted, and the password is never printed: cf runs as a child process, its
  // arguments go straight to it (no shell), and its output is read here and only ids are shown.
  const run = (args: string[]) => {
    const result = spawnSync(process.execPath, ["node_modules/cf/bin/cf", ...args], { encoding: "utf8" });
    if (result.status !== 0) {
      // cf's error can repeat the request, which holds the password and the host. So both are taken out
      // first, and only the end of the message is shown: enough to see why it failed.
      const reason = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.replaceAll(password, "[password]").replaceAll(host, "[host]").trim().slice(-600);
      throw new Error(`cf hyperdrive ${args[1]} failed (exit code ${result.status}). Run "npx cf hyperdrive list" to check. Cloudflare said:\n${reason}`);
    }
    return result.stdout;
  };
  // The same names as in cloudflare.config.ts.
  const worker = target.environment === "staging" ? "learn-mcp-step-18-staging" : "learn-mcp-step-18";
  const listed = run(["hyperdrive", "list"]);
  const configs = JSON.parse(listed.slice(listed.indexOf("["))) as { id: string; name: string }[];

  for (const db of TENANT_DATABASES) {
    const name = db.tier === "shared" ? `${worker}-db` : `${worker}-${db.tier}-db`;
    const origin = { scheme: "postgres", host, port: 5432, database: db.database, user: "mcp_connector", password };
    const existing = configs.find((c) => c.name === name);
    if (existing) {
      run(["hyperdrive", "edit", existing.id, "--body", JSON.stringify({ name, origin, caching: { disabled: true } })]);
      console.log(`Updated ${name} (${db.binding}, database ${db.database}): id ${existing.id}, new password, caching off.`);
    } else {
      const out = run(["hyperdrive", "create", "--body", JSON.stringify({ name, origin, caching: { disabled: true } })]);
      const id = /"id":\s*"([0-9a-f]{32})"/.exec(out)?.[1] ?? "(see npx cf hyperdrive list)";
      console.log(`Created ${name} (${db.binding}, database ${db.database}): id ${id}, caching off.`);
      console.log(`  Put this id in cloudflare.config.ts, under ${target.environment}, for ${db.binding}. Then deploy.`);
    }
  }
}
