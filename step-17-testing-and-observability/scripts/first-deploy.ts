import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";

// The very first deploy of this Worker. Cloudflare refuses to create a Worker whose required
// secrets are missing, and a secret can only be set on a Worker that already exists. So the first
// deploy hands the secret over in a file, `cf deploy --secrets-file`.
//
// You run this yourself, in your own terminal (npm run deploy:first). It makes a NEW random
// BETTER_AUTH_SECRET and CONFIRMATION_KEY for the live server (never the ones in .dev.vars), writes
// them to a temporary file, deploys, and deletes the file whatever happens. They are never printed.
// After this first time, use `npm run deploy`; to change a secret later, use
// `npx cf workers secrets update <NAME>`.

const FILE = ".deploy-secrets.tmp";
const SECRETS = ["BETTER_AUTH_SECRET", "CONFIRMATION_KEY"];

try {
  writeFileSync(FILE, SECRETS.map((name) => `${name}=${randomBytes(32).toString("base64")}\n`).join(""), { mode: 0o600 });
  const result = spawnSync("npx", ["cf", "deploy", "--secrets-file", FILE], { stdio: "inherit", shell: true });
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(FILE, { force: true });
}
