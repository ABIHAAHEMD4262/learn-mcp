import { setTimeout as wait } from "node:timers/promises";
import { DEPLOYED } from "./environments.ts";
import { cf, deployments, healthy, share, versionWithTag } from "./versions.ts";

// The last step of the pipeline: puts the production build, which was made and approved earlier, live in
// two moves. CI runs it (.github/workflows/step-18-ci.yml), after Abiha approves.
//
//   npm run release -- --tag=<release>
//
//   1. Upload the build as a new version. Nobody gets it yet.
//   2. Give it 10% of the calls, and check it several times in a minute.
//   3. Healthy: give it 100%. Not healthy: give the version before it 100% again, and fail.

const { worker, origin } = DEPLOYED.production;
const TRY_FOR_SECONDS = 60;
const CHECKS = 6;

const tag = process.argv.find((a) => a.startsWith("--tag="))?.slice("--tag=".length);
if (!tag || !/^[\w.-]{1,60}$/.test(tag)) throw new Error("Name the release: --tag=v1.0.1-abc1234");

const [live] = deployments(worker);
if (!live) throw new Error(`${worker} was never deployed. Run npm run deploy:first:production once.`);
const old = live.versions[0]!;
if (live.versions.length !== 1) throw new Error("Another release is only half done. Finish it, or run npm run rollback first.");
if (versionWithTag(worker, tag)) throw new Error(`There is already a version with the tag ${tag}.`);

cf(["workers", "versions", "create", "--prebuilt", "--mode", "production", "--tag", tag, "--message", `Release ${tag}`]);
const fresh = versionWithTag(worker, tag);
if (!fresh) throw new Error("The upload worked, but the new version can't be found.");

share(worker, [{ version_id: fresh, percentage: 10 }, { version_id: old.version_id, percentage: 90 }]);
let ok = true;
for (let i = 0; i < CHECKS && ok; i++) {
  await wait((TRY_FOR_SECONDS / CHECKS) * 1000);
  ok = await healthy(origin, worker, fresh).catch(() => false);
}
share(worker, [{ version_id: ok ? fresh : old.version_id, percentage: 100 }]);
if (!ok) throw new Error(`Release ${tag} failed its check, so everybody is back on the version before it.`);
// Queue settings belong to the Worker, not to a version, so they are applied on their own.
cf(["workers", "triggers", "deploy", "--mode", "production"]);
console.log(`Release ${tag} is live. To go back: npm run rollback -- --target=production`);
