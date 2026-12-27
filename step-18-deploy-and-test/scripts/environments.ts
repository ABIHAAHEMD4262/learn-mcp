// The two deployed environments, for every script that reaches or changes one of them.
//
//   --target=staging | --target=production
//
// The Worker names are the same as in cloudflare.config.ts, and so are the addresses. If production gets a
// custom domain there, change its address here too.

export const DEPLOYED = {
  staging: { worker: "learn-mcp-step-18-staging", origin: "https://learn-mcp-step-18-staging.abiha-mcp-3.workers.dev" },
  production: { worker: "learn-mcp-step-18", origin: "https://learn-mcp-step-18.abiha-mcp-3.workers.dev" },
} as const;

export type DeployedName = keyof typeof DEPLOYED;

// `otherwise` is used when there is no flag. Without it, the flag is required.
export function chooseDeployed(args: string[], otherwise?: DeployedName): DeployedName {
  const flag = args.find((a) => a.startsWith("--target"));
  const name = flag === undefined ? otherwise : flag.slice("--target=".length);
  if (name === "staging" || name === "production") return name;
  throw new Error("Say which one: --target=staging or --target=production.");
}
