// Picks which Neon branch a database script (migrate, seed, embed, ...) talks to. Connection strings are
// read from .dev.vars and are never printed, not even in an error.
//
//   (no flag)              step-18-dev, through MIGRATION_DATABASE_URL (the owner role)
//   --target=staging       step-18-staging, through STAGING_MIGRATION_DATABASE_URL
//   --target=production    step-18, the customers' data, through PRODUCTION_MIGRATION_DATABASE_URL
//
// The three strings must point at three different branches. If two are the same (a copy-paste of the
// wrong string), every script refuses to run, so a test can never write to the customers' data.

export type Environment = "dev" | "staging" | "production";
export type Target = { environment: Environment; branch: string; url: string };

const TARGETS: Record<Environment, { branch: string; variable: string }> = {
  dev: { branch: "step-18-dev", variable: "MIGRATION_DATABASE_URL" },
  staging: { branch: "step-18-staging", variable: "STAGING_MIGRATION_DATABASE_URL" },
  production: { branch: "step-18", variable: "PRODUCTION_MIGRATION_DATABASE_URL" },
};

// Neon's host is the branch's endpoint, such as ep-cool-name-123456.region.aws.neon.tech.
// The pooled string adds "-pooler" to the first part; it is still the same branch.
function endpoint(url: string, name: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^([^.]+)-pooler\./, "$1.");
  } catch {
    // Say which variable is broken, never what's in it.
    throw new Error(`${name} in .dev.vars is not a valid connection string.`);
  }
}

export function chooseTarget(args: string[]): Target {
  const flag = args.find((a) => a.startsWith("--target"));
  const environment = flag === undefined ? "dev" : flag.slice("--target=".length);
  // Only the two deployed ones have a flag, so nobody types --target=dev and then forgets the flag.
  if (flag !== undefined && environment !== "staging" && environment !== "production") {
    throw new Error(`Unknown option ${flag}. Use --target=staging or --target=production, or no flag for step-18-dev.`);
  }

  // All three are needed every time, because they are compared. Missing one fails closed.
  const seen = new Map<string, string>();
  for (const { branch, variable } of Object.values(TARGETS)) {
    const url = process.env[variable];
    if (!url) throw new Error(`Add ${variable} (branch ${branch}, role neondb_owner) to .dev.vars. See .dev.vars.example.`);
    const host = endpoint(url, variable);
    const other = seen.get(host);
    if (other) throw new Error(`Refusing to run: ${other} and ${variable} point at the same Neon branch. Each needs its own.`);
    seen.set(host, variable);
  }

  const chosen = environment as Environment;
  const { branch, variable } = TARGETS[chosen];
  return { environment: chosen, branch, url: process.env[variable]! };
}
