import type { TenantContext } from "./context";
import type { TenantEnvelope } from "./names";
import { companyOf } from "./resolve";

// Step 16, prompt 5: work that no person is behind, such as letting an old report expire. It must not
// borrow the rights of the person who once started something. So it runs under its own name, with the
// least it needs: it may write only the tables listed here, and forTenant refuses anything else.
//
// None of them can create an order, or change a company's settings or members.
const MAY_WRITE = {
  // Marks the rows of a message that failed for good, and ends its import.
  "service:imports": ["imports", "import_rows"],
  // Lets a report expire, or records that it failed.
  "service:reports": ["reports"],
  // Reads which events are new, to put them on the queue.
  "service:events": [],
} as const satisfies Record<string, readonly string[]>;

export type ServiceName = keyof typeof MAY_WRITE;
export type ServiceContext = Pick<TenantContext, "orgId" | "tier"> & { readonly service: ServiceName };

export async function asService(service: ServiceName, envelope: TenantEnvelope): Promise<ServiceContext> {
  return { ...(await companyOf(envelope)), service };
}

// Every table a statement writes. All our SQL is fixed text in src/, so this can stay simple.
// "FOR UPDATE" only locks a row, and "DO UPDATE SET" belongs to an INSERT that was already found.
export function tablesWritten(sql: string): string[] {
  const statement = sql.replace(/--.*$/gm, "").replace(/\bFOR\s+UPDATE\b/gi, "").replace(/\bDO\s+UPDATE\s+SET\b/gi, "");
  return [...statement.matchAll(/\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM|MERGE\s+INTO|TRUNCATE(?:\s+TABLE)?)\s+(?:ONLY\s+)?([\w".]+)/gi)].map((m) => m[1]!.toLowerCase());
}

export function checkService(service: ServiceName, sql: string): void {
  for (const table of tablesWritten(sql)) {
    if (!(MAY_WRITE[service] as readonly string[]).includes(table)) throw new Error(`${service} may not write to ${table}.`);
  }
}
