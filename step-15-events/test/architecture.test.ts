// import.meta.glob (below) is typed by "vite/client" in test/tsconfig.json.
import { describe, expect, it } from "vitest";
import { createUser, rpc, tokenFor } from "./helpers";

// Architecture checks: rules about how the code is built, so a later change can't quietly break
// tenant safety. They need no database.
//
// 1. No tool input accepts a company or user ID. The company always comes from the verified token.
// 2. Tools reach Postgres only through src/db/database.ts, and every company query runs inside
//    forTenant(tenant, ...), with the tenant context from the token, never something from the arguments.

// The tool source files, as text (Vite reads them when the tests are built).
const TOOL_SOURCES = import.meta.glob<string>("../src/tools/*.ts", { query: "?raw", import: "default", eager: true });

// Names that would let a caller pick a company or person: org_id, orgId, companyId, tenant,
// user_id, userId, memberId, accountId, ownerId, organization...
const IDENTITY_NAME = /^(org|organi[sz]ation|company|tenant|team|workspace|user|member|account|owner)(_?id)?s?$|(org|organi[sz]ation|company|tenant|user|member|account|owner)_?id/i;

// Every property name in a JSON Schema, however deeply nested.
function propertyNames(schema: unknown): string[] {
  if (!schema || typeof schema !== "object") return [];
  const out: string[] = [];
  for (const [key, value] of Object.entries(schema)) {
    if (key === "properties" && value && typeof value === "object") {
      for (const [name, child] of Object.entries(value)) out.push(name, ...propertyNames(child));
    } else {
      out.push(...propertyNames(value));
    }
  }
  return out;
}

describe("tool inputs", () => {
  it("no tool accepts a company or user ID", async () => {
    const token = await tokenFor(await createUser("Archie Architecture"));
    const tools = (await rpc(token, "tools/list")).result?.tools ?? [];
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      for (const name of propertyNames(tool.inputSchema)) {
        expect(name, `${tool.name} has an input "${name}" that looks like a company or user ID`).not.toMatch(IDENTITY_NAME);
      }
    }
  });

  it("the check itself catches the names it should", () => {
    for (const bad of ["org_id", "orgId", "companyId", "company_id", "tenant", "user_id", "userId", "memberId", "organizationId"]) {
      expect(bad).toMatch(IDENTITY_NAME);
    }
    for (const fine of ["question", "from", "to", "limit", "comparison"]) expect(fine).not.toMatch(IDENTITY_NAME);
  });
});

describe("tool code", () => {
  const files = Object.entries(TOOL_SOURCES);

  it("finds the tool files", () => {
    expect(files.length).toBeGreaterThanOrEqual(5);
  });

  it("no tool talks to Postgres except through src/db/database.ts", () => {
    for (const [file, text] of files) {
      expect(text, file).not.toMatch(/@neondatabase\/serverless/);
      expect(text, file).not.toMatch(/\bneon\(/);
      expect(text, file).not.toMatch(/from "pg"/);
      expect(text, file).not.toMatch(/HYPERDRIVE/);
    }
  });

  it("every company query runs inside forTenant, for the tenant context from the token", () => {
    for (const [file, text] of files) {
      // forTenant's first argument is always the tenant context resolved from the token.
      for (const match of text.matchAll(/forTenant(?:<[^>]*>)?\(\s*([^,]+),/g)) {
        expect(match[1]?.trim(), file).toBe("tenant");
      }
      // catalog() runs with no company set, so it is only for describe_schema's catalog reads.
      if (!file.endsWith("describe-schema.ts")) expect(text, file).not.toMatch(/\bcatalog\b/);
    }
  });

});

describe("per-user state", () => {
  const SOURCES = import.meta.glob<string>("../src/**/*.ts", { query: "?raw", import: "default", eager: true });

  it("only src/state/index.ts reaches the Durable Objects, by the tenant helper's name", () => {
    for (const [file, text] of Object.entries(SOURCES)) {
      if (file.endsWith("/src/state/index.ts")) continue;
      expect(text, file).not.toMatch(/env\.(USER_STATE|COMPANY_EVENTS)|idFromName|getByName|idFromString|newUniqueId/);
    }
    expect(SOURCES["../src/state/index.ts"]).toContain("env.USER_STATE.getByName(tenantObjectName(tenant))");
    expect(SOURCES["../src/state/index.ts"]).toContain('env.COMPANY_EVENTS.getByName(tenantObjectName(tenant, "company"))');
  });

  it("every tool opens the state of the tenant context from the token", () => {
    for (const [file, text] of Object.entries(TOOL_SOURCES)) {
      for (const match of text.matchAll(/getUserState\(([^)]*)\)/g)) expect(match[1]?.trim(), file).toBe("tenant");
    }
  });
});

describe("the import queue", () => {
  const SOURCES = import.meta.glob<string>("../src/**/*.ts", { query: "?raw", import: "default", eager: true });

  it("only src/imports/start.ts sends to the queue, in the envelope of the tenant context", () => {
    for (const [file, text] of Object.entries(SOURCES)) {
      if (file.endsWith("/src/imports/start.ts")) continue;
      expect(text, file).not.toMatch(/env\.ORDER_IMPORTS/);
    }
    expect(SOURCES["../src/imports/start.ts"]).toContain("tenant: tenantEnvelope(tenant)");
  });

  it("the import tools pass on the tenant context from the token", () => {
    for (const [file, text] of Object.entries(TOOL_SOURCES)) {
      for (const match of text.matchAll(/(?:startImport|readImportStatus)\(([^,)]*)/g)) expect(match[1]?.trim(), file).toBe("tenant");
    }
  });
});

describe("the events queue", () => {
  const SOURCES = import.meta.glob<string>("../src/**/*.ts", { query: "?raw", import: "default", eager: true });

  it("only src/events/queue.ts sends to it, and only src/events/callback.ts calls an address an app gave us", () => {
    for (const [file, text] of Object.entries(SOURCES)) {
      if (!file.endsWith("/src/events/queue.ts")) expect(text, file).not.toMatch(/env\.EVENTS_QUEUE/);
      if (file.includes("/src/events/") && !file.endsWith("/callback.ts")) expect(text, file).not.toMatch(/\bfetch\(/);
    }
  });

  it("the event methods act for the tenant context from the token", () => {
    const text = SOURCES["../src/events/protocol.ts"]!;
    const calls = [...text.matchAll(/(?:await |\()(?:subscribe|unsubscribe|readEventsAfter)\(([^,)]*)/g)];
    expect(calls).toHaveLength(3);
    for (const match of calls) expect(match[1]?.trim()).toBe("tenant");
  });
});

describe("the report Workflow", () => {
  const SOURCES = import.meta.glob<string>("../src/**/*.ts", { query: "?raw", import: "default", eager: true });

  it("only src/reports/start.ts, approve.ts, confirm.ts and run.ts reach the Workflow, in the envelope of the tenant context", () => {
    for (const [file, text] of Object.entries(SOURCES)) {
      if (/\/src\/reports\/(start|approve|confirm|run)\.ts$/.test(file)) continue;
      expect(text, file).not.toMatch(/env\.SALES_REPORTS/);
    }
    expect(SOURCES["../src/reports/start.ts"]).toContain("tenant: tenantEnvelope(tenant)");
    expect(SOURCES["../src/reports/approve.ts"]).toContain("approver: tenantEnvelope(tenant)");
    expect(SOURCES["../src/reports/confirm.ts"]).toContain("answeredBy: tenantEnvelope(tenant)");
  });

  it("the report tools and tasks pass on the tenant context from the token", () => {
    const tasks = SOURCES["../src/tasks/index.ts"]!;
    for (const [file, text] of [...Object.entries(TOOL_SOURCES), ["tasks", tasks] as const]) {
      for (const match of text.matchAll(/(?:startReport|readReportStatus|sendApproval|sendConfirmation|cancelReport|countOrders)\(([^,)]*)/g)) expect(match[1]?.trim(), file).toBe("tenant");
    }
  });

  const WORKFLOW = import.meta.glob<string>("../src/reports/workflow.ts", { query: "?raw", import: "default", eager: true })["../src/reports/workflow.ts"]!;

  it("every step has a fixed name: no dates and no random parts, because saved results are found by name", () => {
    const names = [...WORKFLOW.matchAll(/step\.(?:do|sleep|waitForEvent)(?:<[^>]*>)?\(\s*([^,]+),/g)].map((m) => m[1]!.trim());
    expect(names.length).toBeGreaterThanOrEqual(5);
    for (const name of names) expect(name).toMatch(/^("[a-z ]+"|`read orders page \$\{page\}`)$/);
  });
});

describe("tenant routing", () => {
  // Every source file outside the tenant module and the database module, as text.
  const SOURCES = import.meta.glob<string>("../src/**/*.ts", { query: "?raw", import: "default", eager: true });
  const outside = Object.entries(SOURCES).filter(([file]) => !file.includes("/src/tenant/") && !file.endsWith("/src/db/database.ts"));

  it("only src/db/database.ts asks the router for a connection", () => {
    for (const [file, text] of outside) {
      expect(text, file).not.toMatch(/connectionStringFor|bindingFor/);
    }
  });

  it("no tool looks at the tier or names a Hyperdrive binding", () => {
    for (const [file, text] of Object.entries(TOOL_SOURCES)) {
      expect(text, file).not.toMatch(/\.tier\b|\btier\s*===|enterprise/i);
      expect(text, file).not.toMatch(/HYPERDRIVE/);
    }
  });
});
