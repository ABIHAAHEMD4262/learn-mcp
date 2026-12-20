import { StrictMode, useEffect, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import "./order-form.css";
import { useWidget } from "../shared/useWidget";

// The OrderForm widget, shown with open_order_form's result (src/tools/open-order-form.ts links
// them). open_order_form only reads: it hands over the company's customers and products.
//
// The order is created here, when the user presses "Create order": the widget calls create_order
// itself, through the host (app.callServerTool). That call goes to /mcp with the user's own token,
// so the server checks the company and validates everything again, exactly as when the model
// calls create_order. The widget never sends a company ID, and couldn't choose another company if
// it tried. Pressing the button is the user's own confirmation, so nothing is created by the
// model alone.
//
// After the order is saved, the widget tells the model what happened (app.updateModelContext), so
// the conversation can carry on from it ("now show me that customer's orders").

type Customer = { name: string; email: string; city: string };
type Product = { name: string; category: string; listPrice: number };
// The shape of open_order_form's structuredContent (its outputSchema).
type FormData = {
  customers: Customer[];
  products: Product[];
  truncated: boolean;
  prefill: { customerEmail: string | null; items: { product: string; quantity: number }[]; notFound: string[] };
};
// The shape of create_order's structuredContent.
type CreatedOrder = {
  orderNumber: string;
  orderDate: string;
  customer: string;
  lines: { lineNo: number; product: string; quantity: number; unitPrice: number; lineTotal: number }[];
  total: number;
};

type Line = { product: string; quantity: number };

const MAX_LINES = 50;
const MAX_QUANTITY = 10_000;
const money = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
// Today in the user's own time zone, as YYYY-MM-DD (the "sv" locale writes dates that way).
const today = () => new Date().toLocaleDateString("sv");

const emptyLine = (): Line => ({ product: "", quantity: 1 });

// What's wrong with the form, or null when it can be sent. create_order checks all of this
// again on the server; this is only so the user hears about it before pressing the button.
function problemWith(customer: string, lines: Line[], orderDate: string): string | null {
  if (!customer) return "Choose a customer.";
  if (lines.length === 0 || lines.some((l) => !l.product)) return "Choose a product on every line, or remove the empty line.";
  if (lines.some((l) => !Number.isInteger(l.quantity) || l.quantity < 1 || l.quantity > MAX_QUANTITY)) {
    return `Each quantity must be a whole number from 1 to ${MAX_QUANTITY}.`;
  }
  const names = lines.map((l) => l.product);
  if (new Set(names).size !== names.length) return "Each product may appear on only one line. Combine the quantities.";
  if (orderDate && orderDate > today()) return "The order date can't be in the future.";
  return null;
}

function OrderForm() {
  const { app, data, error } = useWidget<FormData>("OrderForm");
  const [customer, setCustomer] = useState("");
  const [lines, setLines] = useState<Line[]>([emptyLine()]);
  const [orderDate, setOrderDate] = useState(today());
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedOrder | null>(null);

  // Fill in what the model passed (only exact matches reach this far), once the form's data arrives.
  function reset(form: FormData) {
    setCustomer(form.prefill.customerEmail ?? "");
    setLines(form.prefill.items.length ? form.prefill.items : [emptyLine()]);
    setOrderDate(today());
    setSaveError(null);
    setCreated(null);
  }
  useEffect(() => {
    if (data) reset(data);
  }, [data]);

  const setLine = (index: number, change: Partial<Line>) =>
    setLines((current) => current.map((line, i) => (i === index ? { ...line, ...change } : line)));

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!app || saving) return;
    const problem = problemWith(customer, lines, orderDate);
    if (problem) {
      setSaveError(problem);
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      // The customer is sent by email, which is unique in a company, so two customers with the
      // same name can't be confused.
      const result = await app.callServerTool({
        name: "create_order",
        // Today is left out, so the server uses its own today: just after midnight here, the
        // server's date (UTC) can still be yesterday, and it would refuse "today" as the future.
        arguments: { customer, items: lines, ...(orderDate !== today() ? { orderDate } : {}) },
      });
      const order = result.structuredContent as CreatedOrder | undefined;
      if (result.isError || !order) {
        // create_order's own message says what was wrong, and that nothing was saved.
        const text = result.content?.find((part) => part.type === "text");
        setSaveError(text && "text" in text ? text.text : "The order wasn't saved. Try again.");
        return;
      }
      setCreated(order);
      // Tell the model, so it knows the order exists without the user retyping it. A host that
      // doesn't support this just ignores it; the order is saved either way.
      app
        .updateModelContext({
          content: [
            {
              type: "text",
              text: `The user created order ${order.orderNumber} for ${order.customer} on ${order.orderDate} in the order form, total ${order.total.toFixed(2)}, with ${order.lines.length} line(s).`,
            },
          ],
        })
        .catch(() => {});
    } catch {
      // The request may or may not have reached the server, so don't invite a blind retry.
      setSaveError("Couldn't reach the server, so it isn't certain whether the order was saved. Ask in the chat to list today's orders before trying again.");
    } finally {
      setSaving(false);
    }
  }

  if (error) return <p className="sr-error" role="alert">{error}</p>;
  if (!data) return <p className="sr-muted">Loading the order form…</p>;

  if (created) {
    return (
      <section className="form" aria-label="Order created">
        <h1>Order {created.orderNumber} created</h1>
        <p className="sr-muted">
          {created.customer} · {created.orderDate}
        </p>
        <ul className="created-lines">
          {created.lines.map((l) => (
            <li key={l.lineNo}>
              {l.quantity} × {l.product} at {money.format(l.unitPrice)} = <strong>{money.format(l.lineTotal)}</strong>
            </li>
          ))}
        </ul>
        <p className="form-total">Total {money.format(created.total)}</p>
        <button type="button" onClick={() => reset({ ...data, prefill: { customerEmail: null, items: [], notFound: [] } })}>
          Start another order
        </button>
      </section>
    );
  }

  if (data.customers.length === 0 || data.products.length === 0) {
    return <p className="sr-muted">Your company has no {data.customers.length === 0 ? "customers" : "products"} yet, so an order can't be created.</p>;
  }

  const priceOf = (name: string) => data.products.find((p) => p.name === name)?.listPrice ?? 0;
  const estimate = lines.reduce((sum, l) => sum + priceOf(l.product) * (l.quantity || 0), 0);

  return (
    <form className="form" aria-label="New order" onSubmit={submit}>
      <h1>New order</h1>
      {data.prefill.notFound.length > 0 && (
        <p className="sr-muted">Not found, so not filled in: {data.prefill.notFound.join(", ")}. Choose them below.</p>
      )}

      <div className="form-row">
        <label htmlFor="customer">Customer</label>
        <select id="customer" value={customer} onChange={(e) => setCustomer(e.target.value)} required>
          <option value="">Choose a customer…</option>
          {data.customers.map((c) => (
            <option key={c.email} value={c.email}>
              {c.name} ({c.city})
            </option>
          ))}
        </select>
      </div>

      <div className="form-row">
        <label htmlFor="order-date">Order date</label>
        <input id="order-date" type="date" value={orderDate} max={today()} onChange={(e) => setOrderDate(e.target.value)} required />
      </div>

      <fieldset className="lines">
        <legend>Lines</legend>
        {lines.map((line, i) => (
          <div className="line" key={i}>
            <select aria-label={`Product, line ${i + 1}`} value={line.product} onChange={(e) => setLine(i, { product: e.target.value })}>
              <option value="">Choose a product…</option>
              {data.products.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name} ({money.format(p.listPrice)})
                </option>
              ))}
            </select>
            <input
              aria-label={`Quantity, line ${i + 1}`}
              type="number"
              min={1}
              max={MAX_QUANTITY}
              step={1}
              value={line.quantity}
              onChange={(e) => setLine(i, { quantity: e.target.valueAsNumber })}
            />
            <button type="button" aria-label={`Remove line ${i + 1}`} disabled={lines.length === 1} onClick={() => setLines(lines.filter((_, j) => j !== i))}>
              ×
            </button>
          </div>
        ))}
        <button type="button" disabled={lines.length >= MAX_LINES} onClick={() => setLines([...lines, emptyLine()])}>
          Add a line
        </button>
      </fieldset>

      {data.truncated && <p className="sr-muted">Only the first 200 customers and products are listed. For others, ask in the chat.</p>}

      <footer className="form-footer">
        <span className="sr-muted">About {money.format(estimate)} at today's list prices</span>
        <button type="submit" className="primary" disabled={!app || saving}>
          {saving ? "Creating…" : "Create order"}
        </button>
      </footer>
      {saveError && (
        <p className="sr-error" role="alert">
          {saveError}
        </p>
      )}
    </form>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrderForm />
  </StrictMode>,
);
