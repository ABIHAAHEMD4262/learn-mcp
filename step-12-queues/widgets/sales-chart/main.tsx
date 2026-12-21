import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import "./sales-chart.css";
import { useWidget } from "../shared/useWidget";

// The SalesChart widget, shown with get_sales_summary's result (src/tools/get-sales-summary.ts
// links them).
//
// It draws the revenue of each group as a bar: months in order, or the top products or customers
// by revenue, plus "Everything else" for the rest. The bars are plain HTML and CSS, so there is no
// chart library to bundle, and a screen reader reads them as a list.
//
// The Month / Product / Customer buttons ask the server for a different breakdown of the same
// period themselves, through the host (app.callServerTool). That call goes to /mcp with the user's
// own token, so the server checks the company again, exactly as when the model calls the tool.
//
// Payload: at most 100 months or 25 products or customers (about 3 KB), far under the hosts'
// limit of roughly 150 KB per tool result.

type GroupBy = "month" | "product" | "customer";
type Cell = string | number | null;
// The shape of get_sales_summary's structuredContent (its outputSchema).
type SummaryResult = {
  groupBy: GroupBy;
  period: { from: string | null; to: string | null };
  totals: { orders: number; revenue: number; averageOrderValue: number };
  groups: Record<string, Cell>[];
  otherRevenue: number;
  truncated: boolean;
};

type Bar = { label: string; detail: string | null; revenue: number };

const GROUPINGS: { value: GroupBy; label: string }[] = [
  { value: "month", label: "Month" },
  { value: "product", label: "Product" },
  { value: "customer", label: "Customer" },
];

const money = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const count = new Intl.NumberFormat();

// Each row names its group in the column called after groupBy ("month", "product" or "customer");
// products also carry their category and customers their city.
function toBars(result: SummaryResult): Bar[] {
  const detailColumn = result.groupBy === "product" ? "category" : result.groupBy === "customer" ? "city" : null;
  const bars = result.groups.map((row) => ({
    label: String(row[result.groupBy] ?? "(none)"),
    detail: detailColumn && row[detailColumn] != null ? String(row[detailColumn]) : null,
    revenue: Number(row.revenue ?? 0),
  }));
  if (result.otherRevenue > 0) bars.push({ label: "Everything else", detail: null, revenue: result.otherRevenue });
  return bars;
}

function describePeriod({ from, to }: SummaryResult["period"]): string {
  if (from && to) return `${from} to ${to}`;
  if (from) return `From ${from}`;
  if (to) return `Up to ${to}`;
  return "All time";
}

function SalesChart() {
  const { app, data, error } = useWidget<SummaryResult>("SalesChart");
  // What is shown: the model's result, or a breakdown the user switched to with the buttons.
  const [shown, setShown] = useState<SummaryResult | null>(null);
  const [loading, setLoading] = useState<GroupBy | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  // A new result from the model replaces whatever the user switched to.
  useEffect(() => {
    if (data) {
      setShown(data);
      setLoadError(null);
    }
  }, [data]);

  async function switchTo(groupBy: GroupBy) {
    if (!app || !shown || groupBy === shown.groupBy) return;
    setLoading(groupBy);
    setLoadError(null);
    try {
      // The same period, a different breakdown.
      const args: Record<string, unknown> = { groupBy };
      if (shown.period.from) args.from = shown.period.from;
      if (shown.period.to) args.to = shown.period.to;
      const result = await app.callServerTool({ name: "get_sales_summary", arguments: args });
      const next = result.structuredContent as SummaryResult | undefined;
      if (result.isError || !next) {
        const text = result.content?.find((part) => part.type === "text");
        setLoadError(text && "text" in text ? text.text : "Couldn't load that breakdown. Try again.");
        return;
      }
      setShown(next);
    } catch {
      setLoadError("Couldn't reach the server. Try again.");
    } finally {
      setLoading(null);
    }
  }

  if (error) return <p className="sr-error" role="alert">{error}</p>;
  if (!shown) return <p className="sr-muted">Loading sales…</p>;

  const bars = toBars(shown);
  const largest = Math.max(...bars.map((b) => b.revenue), 0);

  return (
    <section className="chart" aria-label="Sales chart">
      <header className="chart-header">
        <div>
          <h1>Revenue by {shown.groupBy}</h1>
          <p className="sr-muted">{describePeriod(shown.period)}</p>
        </div>
        <dl className="chart-totals">
          <div>
            <dt>Orders</dt>
            <dd>{count.format(shown.totals.orders)}</dd>
          </div>
          <div>
            <dt>Revenue</dt>
            <dd>{money.format(shown.totals.revenue)}</dd>
          </div>
          <div>
            <dt>Average order</dt>
            <dd>{money.format(shown.totals.averageOrderValue)}</dd>
          </div>
        </dl>
      </header>

      <div className="chart-switch" role="group" aria-label="Break down by">
        {GROUPINGS.map((g) => (
          <button
            key={g.value}
            type="button"
            aria-pressed={shown.groupBy === g.value}
            disabled={!app || loading !== null}
            onClick={() => switchTo(g.value)}
          >
            {loading === g.value ? "Loading…" : g.label}
          </button>
        ))}
      </div>

      {bars.length === 0 ? (
        <p className="sr-muted">No sales in this period.</p>
      ) : (
        <ol className="bars">
          {bars.map((bar, i) => (
            // Two customers can share a name (in different cities), so the key includes the position.
            <li key={`${i}:${bar.label}`}className={bar.label === "Everything else" ? "bar bar-other" : "bar"}>
              <span className="bar-label" title={bar.detail ? `${bar.label} (${bar.detail})` : bar.label}>
                {bar.label}
                {bar.detail && <span className="sr-muted"> · {bar.detail}</span>}
              </span>
              <span className="bar-track" aria-hidden="true">
                <span className="bar-fill" style={{ width: `${largest > 0 ? (bar.revenue / largest) * 100 : 0}%` }} />
              </span>
              <span className="bar-value">{money.format(bar.revenue)}</span>
            </li>
          ))}
        </ol>
      )}

      {shown.truncated && <p className="sr-muted">Only the first 100 months are shown. Ask for a shorter period to see the rest.</p>}
      {loadError && (
        <p className="sr-error" role="alert">
          {loadError}
        </p>
      )}
    </section>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SalesChart />
  </StrictMode>,
);
