import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { DEPLOYED, chooseDeployed } from "./environments.ts";

// The very first deploy of a Worker. Cloudflare refuses to create a Worker whose required
// secrets are missing, and a secret can only be set on a Worker that already exists. So the first
// deploy hands the secrets over in a file, `cf deploy --secrets-file`.
//
//   npm run deploy:first:staging       npm run deploy:first:production
//
// You run this yourself, in your own terminal, once for each environment. Each time it makes NEW random
// values for BETTER_AUTH_SECRET and CONFIRMATION_KEY (never the ones in .dev.vars), so staging and
// production never share one. It writes them to a temporary file, deploys, and deletes the file whatever
// happens. They are never printed. Afterwards, staging and production are deployed by the pipeline; to
// change a secret later, use `npx cf workers secrets update <NAME> --worker <worker>`.

const FILE = ".deploy-secrets.tmp";
const SECRETS = ["BETTER_AUTH_SECRET", "CONFIRMATION_KEY"];
const mode = chooseDeployed(process.argv.slice(2));

// Running it twice would replace the live secrets: everybody would be signed out. A Worker that is already
// there answers on its address with 401 (no token), and an address without a Worker answers with 404.
const answer = await fetch(`${DEPLOYED[mode].origin}/mcp`, { method: "POST" });
if (answer.status === 401) {
  console.error(`${DEPLOYED[mode].worker} is already live, so its secrets exist. Nothing was changed.`);
  process.exit(1);
}

try {
  writeFileSync(FILE, SECRETS.map((name) => `${name}=${randomBytes(32).toString("base64")}\n`).join(""), { mode: 0o600 });
  const result = spawnSync("npx", ["cf", "deploy", "--mode", mode, "--secrets-file", FILE], { stdio: "inherit", shell: true });
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(FILE, { force: true });
}
