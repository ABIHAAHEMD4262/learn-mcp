import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { canRead } from "../auth/scopes";
import type { TenantContext } from "../tenant";
import { forTenant } from "../db/database";
import { databaseUnavailable, toolResult } from "./result";

// Runs one question twice for the caller's company: against the flat spreadsheet as it arrived
// (staging.flat_sales) and against the normalized tables, then lists where the answers differ
// and which anomaly of the flat design causes each difference. This is the step's lesson as a
// tool: the model can show a user *why* the database is designed the way it is.

type Row = Record<string, unknown>;

// A value that is a plain number, so the flat sheet's text columns can be summed safely.
// Rows with lists in a cell ("4.50, 3.25") don't match and are counted as unsummable instead.
// The pattern '^[0-9]+(\.[0-9]+)?$' is written out in each query, so every query is one fixed string.
//
// Every query has LIMIT 201: at most ROW_CAP rows are shown, and one extra row means there were more.
const ROW_CAP = 200;

const COMPARISONS = {
  customer_cities: {
    about: "where each customer is: the flat sheet can give one customer several cities (update anomaly)",
    flat: `
      SELECT customer_name AS customer,
             array_to_json(array_agg(DISTINCT customer_city ORDER BY customer_city)) AS cities,
             count(*)::int AS lines
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY customer_name
      ORDER BY customer_name
      LIMIT 201`,
    normalized: `
      SELECT name AS customer, city
      FROM customers
      WHERE org_id = $1
      ORDER BY name
      LIMIT 201`,
    differences(flat: Row[], normalized: Row[]): string[] {
      const cityOf = new Map(normalized.map((r) => [r.customer, r.city]));
      return flat
        .filter((r) => Array.isArray(r.cities) && r.cities.length > 1)
        .map(
          (r) =>
            `${r.customer}: the flat sheet says ${(r.cities as string[]).join(" and ")} on different rows, because the city was repeated on every order line and only some rows were updated when they moved (update anomaly). The customers table stores it once: ${cityOf.get(r.customer) ?? "unknown"}.`,
        );
    },
  },
  revenue_by_category: {
    about: "revenue per category: the flat sheet splits one category across spellings and can't total rows that hold lists",
    flat: `
      SELECT category,
             count(*)::int AS lines,
             round(sum(CASE WHEN unit_price ~ '^[0-9]+(\\.[0-9]+)?$' AND quantity ~ '^[0-9]+(\\.[0-9]+)?$'
                            THEN unit_price::numeric * quantity::numeric END), 2)::float8 AS revenue,
             count(*) FILTER (WHERE NOT (unit_price ~ '^[0-9]+(\\.[0-9]+)?$' AND quantity ~ '^[0-9]+(\\.[0-9]+)?$'))::int AS unsummable_lines
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY category
      ORDER BY category
      LIMIT 201`,
    normalized: `
      SELECT c.name AS category,
             count(*)::int AS lines,
             round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
      FROM order_items i
      JOIN products p   ON p.org_id = i.org_id AND p.product_id = i.product_id
      JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE i.org_id = $1
      GROUP BY c.name
      ORDER BY c.name
      LIMIT 201`,
    differences(flat: Row[], normalized: Row[]): string[] {
      const out: string[] = [];
      const clean = new Set(normalized.map((r) => r.category));
      for (const r of flat.filter((r) => !clean.has(r.category))) {
        out.push(`The flat sheet has a category "${r.category}" (${r.lines} lines) that is a second spelling of an existing one, so its revenue is split across two groups. The categories table stores each name once.`);
      }
      const unsummable = flat.reduce((n, r) => n + Number(r.unsummable_lines ?? 0), 0);
      if (unsummable > 0) {
        out.push(`${unsummable} flat rows hold several products, prices and quantities in one cell, so SQL can't total them (first normal form). Their sales are missing from the flat totals.`);
      }
      const total = (rows: Row[]) => rows.reduce((n, r) => n + Number(r.revenue ?? 0), 0);
      const gap = Math.round((total(normalized) - total(flat)) * 100) / 100;
      if (gap !== 0) out.push(`Total revenue differs by ${gap.toFixed(2)}: the normalized tables count every sale, the flat sheet doesn't.`);
      return out;
    },
  },
  product_prices: {
    about: "each product's prices: a real price change kept on order lines, versus cells that aren't a single product",
    flat: `
      SELECT product_name AS product,
             array_to_json(array_agg(DISTINCT unit_price ORDER BY unit_price)) AS prices,
             count(*)::int AS lines
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY product_name
      ORDER BY product_name
      LIMIT 201`,
    normalized: `
      SELECT p.name AS product,
             p.list_price::float8 AS list_price,
             array_to_json(array_agg(DISTINCT i.unit_price::float8 ORDER BY i.unit_price::float8)) AS sale_prices
      FROM products p
      JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
      WHERE p.org_id = $1
      GROUP BY p.name, p.list_price
      ORDER BY p.name
      LIMIT 201`,
    differences(flat: Row[], normalized: Row[]): string[] {
      const out: string[] = [];
      for (const r of flat.filter((r) => String(r.product).includes(", "))) {
        out.push(`"${r.product}" is two products in one cell (first normal form), so it can't be looked up as a product. The normalized tables split it into separate order lines.`);
      }
      for (const r of normalized.filter((r) => Array.isArray(r.sale_prices) && r.sale_prices.length > 1)) {
        out.push(`${r.product} sold at ${(r.sale_prices as number[]).join(" and ")}; today's list price is ${r.list_price}. This is a real price change, not an error: order_items keeps the price at the time of sale on purpose, so old orders keep their totals.`);
      }
      return out;
    },
  },
} as const;

type ComparisonName = keyof typeof COMPARISONS;
const COMPARISON_NAMES = Object.keys(COMPARISONS) as [ComparisonName, ...ComparisonName[]];

const CompareInput = z.object({
  comparison: z.enum(COMPARISON_NAMES, { error: `Unknown comparison. Use one of: ${COMPARISON_NAMES.join(", ")}.` })
    .describe(`Which question to run on both designs: ${COMPARISON_NAMES.map((n) => `${n} (${COMPARISONS[n].about})`).join("; ")}.`),
});

const CompareOutput = z.object({
  comparison: z.enum(COMPARISON_NAMES),
  flat: z.array(z.record(z.string(), z.unknown())).describe("The answer from staging.flat_sales, the spreadsheet as it arrived."),
  normalized: z.array(z.record(z.string(), z.unknown())).describe("The answer from the normalized (3NF) tables."),
  differences: z.array(z.string()).describe("Each place the answers differ, and the anomaly that causes it."),
  truncated: z.boolean().describe(`True when a design had more than ${ROW_CAP} rows and only the first ${ROW_CAP} are shown.`),
});

export function registerCompareDesigns(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat and normalized designs",
      description:
        "Run the same question against the original flat sales spreadsheet and the normalized tables, for the signed-in user's company, and explain every difference. Use this when the user asks why the database is designed this way, why the old spreadsheet gave wrong or contradictory answers (for example a customer with two cities), or what normalization fixed.",
      scopeChallenge: canRead,
      inputSchema: CompareInput,
      outputSchema: CompareOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ comparison }) => {
      const chosen = COMPARISONS[comparison];
      let flat: Row[];
      let normalized: Row[];
      try {
        [flat, normalized] = await forTenant(tenant, (query) =>
          Promise.all([query<Row>(chosen.flat, [tenant.orgId]), query<Row>(chosen.normalized, [tenant.orgId])]),
        );
      } catch (error) {
        return databaseUnavailable(error, "the two designs could not be compared");
      }

      const truncated = flat.length > ROW_CAP || normalized.length > ROW_CAP;
      flat = flat.slice(0, ROW_CAP);
      normalized = normalized.slice(0, ROW_CAP);
      const differences = chosen.differences(flat, normalized);
      let summary: string;
      if (flat.length === 0 && normalized.length === 0) {
        summary = "Your company has no sales data yet, in either design.";
      } else if (flat.length === 0) {
        summary = "Your company has normalized sales data but no flat spreadsheet to compare it with.";
      } else {
        summary =
          `Compared ${comparison} on the flat spreadsheet (${flat.length} rows) and the normalized tables (${normalized.length} rows). ` +
          (differences.length === 0
            ? "The two designs give the same answer."
            : `${differences.length} difference(s):\n` + differences.map((d) => `- ${d}`).join("\n"));
      }
      if (truncated) summary += `\n(Only the first ${ROW_CAP} rows of each design were compared.)`;
      return toolResult(summary, { comparison, flat, normalized, differences, truncated });
    },
  );
}
