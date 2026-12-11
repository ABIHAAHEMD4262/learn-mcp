import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";

// The very first deploy of this Worker. Cloudflare refuses to create a Worker whose required
// secrets are missing, and a secret can only be set on a Worker that already exists. So the first
// deploy hands the secret over in a file, `cf deploy --secrets-file`.
//
// You run this yourself, in your own terminal (npm run deploy:first). It makes a NEW random
// BETTER_AUTH_SECRET for the live server (never the one in .dev.vars), writes it to a temporary
// file, deploys, and deletes the file whatever happens. The secret is never printed.
// After this first time, use `npm run deploy`; to change the secret later, use
// `npx cf workers secrets update BETTER_AUTH_SECRET`.

const FILE = ".deploy-secrets.tmp";
const secret = randomBytes(32).toString("base64");

try {
  writeFileSync(FILE, `BETTER_AUTH_SECRET=${secret}\n`, { mode: 0o600 });
  const result = spawnSync("npx", ["cf", "deploy", "--secrets-file", FILE], { stdio: "inherit", shell: true });
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(FILE, { force: true });
}
