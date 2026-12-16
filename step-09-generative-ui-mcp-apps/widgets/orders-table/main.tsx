import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { useWidget } from "../shared/useWidget";

// The OrdersTable widget for list_orders. For now (prompt 3) it only proves the build and the
// connection to the host: it shows how many orders arrived. Prompt 4 turns it into the real table.

type OrdersResult = { orders: unknown[]; matchingOrders: number };

function OrdersTable() {
  const { data, error } = useWidget<OrdersResult>("OrdersTable");
  if (error) return <p className="sr-error">{error}</p>;
  if (!data) return <p className="sr-muted">Loading orders…</p>;
  return (
    <p>
      {data.orders.length} of {data.matchingOrders} orders
    </p>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrdersTable />
  </StrictMode>,
);
