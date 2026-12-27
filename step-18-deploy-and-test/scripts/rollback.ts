import { DEPLOYED, chooseDeployed } from "./environments.ts";
import { deployments, healthy, share } from "./versions.ts";

// Puts an earlier version back, in one step, for everybody:
//
//   npm run rollback -- --target=production               the version that was fully live before this one
//   npm run rollback -- --target=production --to=<id>     a version you name
//
// It changes the CODE only. Rows in the database, queues and secrets stay as they are, so the older code
// must be able to work with them (RELEASE.md, "Database changes").

const args = process.argv.slice(2);
const { worker, origin } = DEPLOYED[chooseDeployed(args)];
const history = deployments(worker);
const now = history[0]?.versions ?? [];
const named = args.find((a) => a.startsWith("--to="))?.slice("--to=".length);
// During a release two versions share the calls. Then the bigger share is the old one, and it was live before.
const before = history.slice(1).find((d) => d.versions.length === 1 && !(now.length === 1 && d.versions[0]!.version_id === now[0]!.version_id));
const target = named ?? before?.versions[0]!.version_id;
if (!target) throw new Error("There is no earlier version to go back to.");

const started = Date.now();
share(worker, [{ version_id: target, percentage: 100 }]);
const ok = await healthy(origin, worker, target);
console.log(`${ok ? "Healthy" : "NOT healthy"} after ${((Date.now() - started) / 1000).toFixed(1)} seconds.`);
if (!ok) process.exitCode = 1;
