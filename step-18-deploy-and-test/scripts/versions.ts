import { spawnSync } from "node:child_process";

// What `npm run release` and `npm run rollback` share: which version of a Worker gets which part of the calls.

export function cf(args: string[]): string {
  // No shell, so nothing in an argument is ever run as a command.
  const result = spawnSync(process.execPath, ["node_modules/cf/bin/cf", ...args], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`cf ${args.slice(0, 3).join(" ")} failed:\n${`${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim().slice(-1500)}`);
  return result.stdout;
}

// cf prints a line about paging before the JSON.
function json(output: string): unknown {
  return JSON.parse(output.slice(output.search(/^[[{]/m)));
}

type Share = { version_id: string; percentage: number };
type Deployment = { created_on: string; versions: Share[] };

// Newest first.
export function deployments(worker: string): Deployment[] {
  const { deployments } = json(cf(["workers", "deployments", "list", "--worker", worker])) as { deployments: Deployment[] };
  return deployments.sort((a, b) => b.created_on.localeCompare(a.created_on));
}

export function versionWithTag(worker: string, tag: string): string | undefined {
  const versions = json(cf(["workers", "versions", "list", "--worker", worker])) as { id: string; annotations?: Record<string, string> }[];
  return versions.find((v) => v.annotations?.["workers/tag"] === tag)?.id;
}

export function share(worker: string, versions: Share[]): void {
  cf(["workers", "deployments", "create", "--worker", worker, "--strategy", "percentage", "--versions", JSON.stringify(versions)]);
  console.log(`${worker}: ${versions.map((v) => `${v.percentage}% ${v.version_id}`).join(", ")}`);
}

// Is this version up? It must say where to sign in, and refuse a call without a token. The header sends the
// request to that version, whatever its share of the calls is (Cloudflare: version overrides).
export async function healthy(origin: string, worker: string, version: string): Promise<boolean> {
  const headers = { "Cloudflare-Workers-Version-Overrides": `${worker}="${version}"` };
  const about = await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`, { headers });
  const resource = about.ok ? ((await about.json()) as { resource?: string }).resource : undefined;
  const call = await fetch(`${origin}/mcp`, { method: "POST", headers });
  const ok = resource === `${origin}/mcp` && call.status === 401;
  if (!ok) console.error(`Not healthy: the sign-in document said ${about.status}, and a call without a token said ${call.status} (401 is right).`);
  return ok;
}
