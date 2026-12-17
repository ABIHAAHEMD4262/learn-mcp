import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import "./orders-table.css";
import { useWidget } from "../shared/useWidget";

// The OrdersTable widget, shown with list_orders' result (src/tools/list-orders.ts links them).
//
// It renders the page the model asked for, and a "Load more" button that asks the server for the
// next page itself, through the host (app.callServerTool), with the same filters and the
// nextCursor from the last page. That call goes to /mcp with the user's own token, so the server
// checks the company again: the widget can only ever see the signed-in company's orders.
//
// Payload: list_orders returns at most 50 orders a page (about 6 KB), far under the hosts' limit
// of roughly 150 KB per tool result, so the widget never has to trim anything.

// The shape of list_orders' structuredContent (its outputSchema in src/tools/list-orders.ts).
type Order = { orderNumber: string; orderDate: string; customer: string; lines: number; units: number; total: number };
type OrdersResult = {
  period: { from: string | null; to: string | null };
  filters: { customer: string | null; product: string | null };
  orders: Order[];
  matchingOrders: number;
  matchingRevenue: number;
  nextCursor: string | null;
};

const money = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const count = new Intl.NumberFormat();

function describeScope(result: OrdersResult): string {
  const parts: string[] = [];
  const { from, to } = result.period;
  if (from && to) parts.push(`${from} to ${to}`);
  else if (from) parts.push(`from ${from}`);
  else if (to) parts.push(`up to ${to}`);
  if (result.filters.customer) parts.push(`customer contains “${result.filters.customer}”`);
  if (result.filters.product) parts.push(`product contains “${result.filters.product}”`);
  return parts.length ? parts.join(" · ") : "All orders";
}

function OrdersTable() {
  const { app, data, error } = useWidget<OrdersResult>("OrdersTable");
  // The orders shown so far: the model's page, plus any pages loaded with "Load more".
  const [orders, setOrders] = useState<Order[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // A new result from the model (for example after it changes the filters) starts the table again.
  useEffect(() => {
    if (!data) return;
    setOrders(data.orders);
    setNextCursor(data.nextCursor);
    setLoadError(null);
  }, [data]);

  async function loadMore() {
    if (!app || !data || !nextCursor) return;
    setLoading(true);
    setLoadError(null);
    try {
      // The same filters as the first page, as list_orders requires for a cursor.
      const args: Record<string, unknown> = { cursor: nextCursor };
      if (data.period.from) args.from = data.period.from;
      if (data.period.to) args.to = data.period.to;
      if (data.filters.customer) args.customer = data.filters.customer;
      if (data.filters.product) args.product = data.filters.product;
      const result = await app.callServerTool({ name: "list_orders", arguments: args });
      const page = result.structuredContent as OrdersResult | undefined;
      if (result.isError || !page) {
        const text = result.content?.find((part) => part.type === "text");
        setLoadError(text && "text" in text ? text.text : "Couldn't load more orders. Try again.");
        return;
      }
      setOrders((shown) => [...shown, ...page.orders]);
      setNextCursor(page.nextCursor);
    } catch {
      setLoadError("Couldn't reach the server. Try again.");
    } finally {
      setLoading(false);
    }
  }

  if (error) return <p className="sr-error" role="alert">{error}</p>;
  if (!data) return <p className="sr-muted">Loading orders…</p>;

  return (
    <section className="orders" aria-label="Orders">
      <header className="orders-header">
        <div>
          <h1>Orders</h1>
          <p className="sr-muted">{describeScope(data)}</p>
        </div>
        <dl className="orders-totals">
          <div>
            <dt>Matching orders</dt>
            <dd>{count.format(data.matchingOrders)}</dd>
          </div>
          <div>
            <dt>Total value</dt>
            <dd>{money.format(data.matchingRevenue)}</dd>
          </div>
        </dl>
      </header>

      {orders.length === 0 ? (
        <p className="sr-muted">No orders match.</p>
      ) : (
        <div className="orders-scroll">
          <table>
            <caption className="visually-hidden">Orders, newest first</caption>
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Date</th>
                <th scope="col">Customer</th>
                <th scope="col" className="num">Lines</th>
                <th scope="col" className="num">Units</th>
                <th scope="col" className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {orders.map((order) => (
                <tr key={order.orderNumber}>
                  <th scope="row">{order.orderNumber}</th>
                  <td>{order.orderDate}</td>
                  <td>{order.customer}</td>
                  <td className="num">{count.format(order.lines)}</td>
                  <td className="num">{count.format(order.units)}</td>
                  <td className="num">{money.format(order.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <footer className="orders-footer">
        <span className="sr-muted">
          Showing {count.format(orders.length)} of {count.format(data.matchingOrders)}
        </span>
        {nextCursor && (
          <button type="button" onClick={loadMore} disabled={loading || !app}>
            {loading ? "Loading…" : "Load more"}
          </button>
        )}
      </footer>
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
    <OrdersTable />
  </StrictMode>,
);
