// Picks which Neon branch a database script (migrate, seed) talks to, and refuses the deployed
// branch unless you ask for it by name. Connection strings are read from .dev.vars and are never
// printed, not even in an error.
//
//   (no flag)            step-06-dev, through MIGRATION_DATABASE_URL (the owner role)
//   --target=step-06     step-06, the branch the deployed Worker reads, through STEP06_MIGRATION_DATABASE_URL
//
// Without the flag, the script also checks that MIGRATION_DATABASE_URL doesn't point at the
// step-06 branch by mistake (for example a copy-paste of the wrong string): same host, refused.

export type Target = { branch: "step-06-dev" | "step-06"; url: string };

const DEPLOYED_FLAG = "--target=step-06";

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
  const unknown = args.find((a) => a.startsWith("--target") && a !== DEPLOYED_FLAG);
  if (unknown) throw new Error(`Unknown option ${unknown}. The only target option is ${DEPLOYED_FLAG}.`);

  const dev = process.env.MIGRATION_DATABASE_URL;
  const deployed = process.env.STEP06_MIGRATION_DATABASE_URL;
  // Both are needed either way: the check below compares them. Missing one fails closed.
  if (!dev || !deployed) {
    throw new Error(
      "Add both MIGRATION_DATABASE_URL (step-06-dev, neondb_owner) and STEP06_MIGRATION_DATABASE_URL (step-06, neondb_owner) to .dev.vars. See .dev.vars.example.",
    );
  }

  if (args.includes(DEPLOYED_FLAG)) return { branch: "step-06", url: deployed };

  if (endpoint(dev, "MIGRATION_DATABASE_URL") === endpoint(deployed, "STEP06_MIGRATION_DATABASE_URL")) {
    throw new Error(
      `Refusing to run: MIGRATION_DATABASE_URL points at the step-06 branch. Put the step-06-dev string there. To change step-06 on purpose, add ${DEPLOYED_FLAG}.`,
    );
  }
  return { branch: "step-06-dev", url: dev };
}
