// import.meta.glob (below) is typed by "vite/client" in test/tsconfig.json.
import { describe, expect, it } from "vitest";

// A check of the queries themselves (book lesson 19.10): every company table a query reads must
// be tied to the caller's company, $1, by its own `org_id = $1` or through a chain of
// `x.org_id = y.org_id` joins that ends at $1.
//
// Why this exists alongside the data matrix: row-level security hides other companies' rows from
// a query that forgot its org_id filter, so the matrix (test/tenants.test.ts) can't tell the
// difference. But the forgotten filter is still a bug: one broken or removed policy later, and
// that query leaks. This test reads the SQL instead of running it, so it fails the moment a
// query loses its filter, whatever the policies do. (NOTES.md says which check catches which bug.)
//
// It reads every SQL string in src/tools, src/sales, src/search, src/imports and src/reports, so a new query is checked automatically.

const SOURCES = {
  ...import.meta.glob<string>("../src/tools/*.ts", { query: "?raw", import: "default", eager: true }),
  ...import.meta.glob<string>("../src/sales/*.ts", { query: "?raw", import: "default", eager: true }),
  ...import.meta.glob<string>("../src/search/*.ts", { query: "?raw", import: "default", eager: true }),
  ...import.meta.glob<string>("../src/imports/*.ts", { query: "?raw", import: "default", eager: true }),
  ...import.meta.glob<string>("../src/reports/*.ts", { query: "?raw", import: "default", eager: true }),
};

const COMPANY_TABLES = [
  "categories", "customers", "products", "orders", "order_items",
  "flat_sales", "sales_1nf", "orders_2nf", "order_lines_2nf",
  "policy_documents", "policy_passages",
  "imports", "import_rows", "reports",
];

// Words that can follow a table name but are not an alias.
const NOT_ALIAS = new Set(["WHERE", "JOIN", "ON", "GROUP", "ORDER", "LIMIT", "LEFT", "INNER", "CROSS", "WITH", "USING", "SET", "AS", "OVERRIDING", "SELECT", "VALUES"]);

// Every SQL statement written as a template literal: one that starts with SELECT, WITH, INSERT,
// UPDATE or DELETE (after whitespace). Prose strings ("Orders from ...") don't match.
export function sqlStrings(source: string): string[] {
  return [...source.matchAll(/`(\s*(?:SELECT|WITH|INSERT|UPDATE|DELETE)\b[^`]*)`/g)].map((m) => m[1]!);
}

// Returns the company tables in `sql` that are NOT tied to $1. An empty list means the query is fine.
export function unscopedTables(sql: string): string[] {
  const tableRef = new RegExp(String.raw`\b(?:FROM|JOIN)\s+(?:(?:public|staging)\.)?(${COMPANY_TABLES.join("|")})\b(?:\s+(?:AS\s+)?([A-Za-z_]\w*))?`, "g");
  const refs: { table: string; alias: string }[] = [];
  for (const m of sql.matchAll(tableRef)) {
    const word = m[2];
    const alias = word && !NOT_ALIAS.has(word.toUpperCase()) ? word : m[1]!;
    refs.push({ table: m[1]!, alias });
  }

  // Which aliases are tied to $1: directly (`a.org_id = $1`, or a bare `org_id = $1` for a table
  // with no alias), or by an org_id join to one that is.
  const anchored = new Set<string>();
  for (const m of sql.matchAll(/\b(\w+)\.org_id\s*=\s*\$1\b/g)) anchored.add(m[1]!);
  if (/(?<![.\w])org_id\s*=\s*\$1\b/.test(sql)) for (const r of refs) if (r.alias === r.table) anchored.add(r.alias);
  const joins = [...sql.matchAll(/\b(\w+)\.org_id\s*=\s*(\w+)\.org_id\b/g)].map((m) => [m[1]!, m[2]!] as const);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [a, b] of joins) {
      if (anchored.has(a) !== anchored.has(b)) {
        anchored.add(a);
        anchored.add(b);
        grew = true;
      }
    }
  }
  return refs.filter((r) => !anchored.has(r.alias)).map((r) => `${r.table} (as ${r.alias})`);
}

describe("every query is tied to the caller's company", () => {
  const queries = Object.entries(SOURCES).flatMap(([file, text]) => sqlStrings(text).map((sql) => ({ file, sql })));

  it("finds the queries (so the check below isn't passing on nothing)", () => {
    expect(queries.length).toBeGreaterThanOrEqual(15);
  });

  it("every company table each query reads has org_id = $1, directly or through its joins", () => {
    const problems = queries
      .map(({ file, sql }) => ({ file, tables: unscopedTables(sql), start: sql.trim().slice(0, 80) }))
      .filter((p) => p.tables.length > 0);
    expect(problems, "These queries read company tables without an org_id = $1 filter").toEqual([]);
  });

  it("the check catches the mistakes it should, and passes good queries", () => {
    expect(unscopedTables("SELECT * FROM orders o WHERE o.order_date > now()")).toEqual(["orders (as o)"]);
    expect(unscopedTables("SELECT * FROM orders WHERE order_date > now()")).toEqual(["orders (as orders)"]);
    // A join only to each other, with no $1 anywhere, is still unscoped.
    expect(unscopedTables("SELECT * FROM orders o JOIN customers c ON c.org_id = o.org_id")).toHaveLength(2);
    // $2 is not the company.
    expect(unscopedTables("SELECT * FROM orders o WHERE o.org_id = $2")).toEqual(["orders (as o)"]);
    expect(unscopedTables("SELECT * FROM orders o JOIN customers c ON c.org_id = o.org_id WHERE o.org_id = $1")).toEqual([]);
    expect(unscopedTables("SELECT * FROM staging.flat_sales WHERE org_id = $1")).toEqual([]);
  });
});
