import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { canRead } from "../auth/scopes";
import { catalog } from "../db/database";
import type { TenantContext } from "../tenant";
import { databaseUnavailable, toolResult } from "./result";

// Reads the shape of the sales tables from Postgres's own catalog, so the answer always matches
// the migrations that actually ran. It returns structure only (names, types, keys), never rows,
// so it is the same for every company.

// The normalized tables the tools read, and what each one holds, in a sensible reading order.
const TABLES: Record<string, string> = {
  categories: "Product categories. One row per category name per company.",
  customers: "The company's customers. Each customer's name, email and city are stored once, here.",
  products: "The catalog. Each product belongs to one category and has today's list price.",
  orders: "One row per order: which customer, and on what date.",
  order_items: "One row per order line: which product, how many, and the unit price at the time of sale.",
};
const TABLE_NAMES = Object.keys(TABLES);

const ColumnsQuery = `
  SELECT table_name, column_name, data_type, is_nullable = 'YES' AS nullable
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = ANY($1::text[])
  ORDER BY table_name, ordinal_position`;

// contype: p = primary key, f = foreign key, u = unique, c = check.
const ConstraintsQuery = `
  SELECT cl.relname AS table_name, co.contype AS kind, pg_get_constraintdef(co.oid) AS definition
  FROM pg_constraint co
  JOIN pg_class cl ON cl.oid = co.conrelid
  WHERE cl.relnamespace = 'public'::regnamespace AND cl.relname = ANY($1::text[])
  ORDER BY cl.relname, co.contype, co.conname`;

const Column = z.object({ name: z.string(), type: z.string(), nullable: z.boolean() });
const Table = z.object({
  name: z.string(),
  description: z.string(),
  columns: z.array(Column),
  primaryKey: z.string().describe('For example "PRIMARY KEY (org_id, order_id)".'),
  foreignKeys: z.array(z.string()).describe('For example "FOREIGN KEY (org_id, customer_id) REFERENCES customers(org_id, customer_id)".'),
  unique: z.array(z.string()),
  checks: z.array(z.string()),
});
const DescribeSchemaOutput = z.object({
  tables: z.array(Table),
  notes: z.array(z.string()),
});

const NOTES = [
  "Every table has org_id, the company that owns the row. It is part of every primary key and every foreign key, so no row can point at another company's row.",
  "order_items.unit_price repeats the product's price on purpose: it is the price at the time of sale, which must not change when the list price does.",
  "staging.flat_sales holds the original flat spreadsheet these tables were normalized from (see compare_designs).",
];

export function registerDescribeSchema(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describe the sales database's tables: their columns, types, primary keys, foreign keys and constraints, and what each table holds. Use this to explain which tables there are, how the data is organized and how tables relate. For why it is designed this way, or what normalization fixed, use compare_designs. It returns structure only, no sales data.",
      scopeChallenge: canRead,
      inputSchema: z.object({}),
      outputSchema: DescribeSchemaOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      type ColumnRow = { table_name: string; column_name: string; data_type: string; nullable: boolean };
      type ConstraintRow = { table_name: string; kind: string; definition: string };
      let columns: ColumnRow[];
      let constraints: ConstraintRow[];
      try {
        [columns, constraints] = await Promise.all([
          catalog<ColumnRow>(tenant, ColumnsQuery, [TABLE_NAMES]),
          catalog<ConstraintRow>(tenant, ConstraintsQuery, [TABLE_NAMES]),
        ]);
      } catch (error) {
        return databaseUnavailable(error, "the schema could not be read");
      }

      const tables = TABLE_NAMES.map((name) => {
        const own = constraints.filter((c) => c.table_name === name);
        const of = (kind: string) => own.filter((c) => c.kind === kind).map((c) => c.definition);
        return {
          name,
          description: TABLES[name] ?? "",
          columns: columns
            .filter((c) => c.table_name === name)
            .map((c) => ({ name: c.column_name, type: c.data_type, nullable: c.nullable })),
          primaryKey: of("p")[0] ?? "none",
          foreignKeys: of("f"),
          unique: of("u"),
          checks: of("c"),
        };
      });

      const summary =
        "The sales database has five tables:\n" +
        tables
          .map((t) => `- ${t.name} (${t.columns.map((c) => c.name).join(", ")}): ${t.description} ${t.primaryKey}.`)
          .join("\n") +
        "\n" +
        NOTES.join("\n");
      return toolResult(summary, { tables, notes: NOTES });
    },
  );
}
