import { MAX_QUANTITY } from "../sales/limits";
import { today } from "../sales/save-order";
import type { ImportMessage } from "./message";

// Checks one CSV row on its own, before any database lookup. Returns the values, or the reason the
// row can't be imported, written so the user can fix that row. Everything the database would refuse
// is caught here: one bad row must never make the other 49 in its message fail.

export type CheckedRow = { row: number; customer: string; orderDate: string; product: string; quantity: number; unitPrice: string | null };

// The most numeric(10,2) can hold.
const MAX_PRICE = 99_999_999.99;

// A real calendar date: 2025-02-30 has the right shape but doesn't exist.
function isRealDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

const show = (value: string) => `"${value.slice(0, 40)}"`;

export function checkRow({ row, cells }: ImportMessage["rows"][number]): CheckedRow | { row: number; reason: string } {
  const bad = (reason: string) => ({ row, reason });
  if (!cells) return bad("This row has more or fewer values than the header has columns. A value with a comma in it needs double quotes.");
  const { customer, order_date: orderDate, product, quantity, unit_price: unitPrice } = cells;

  if (!customer) return bad("The customer is empty.");
  if (customer.length > 200) return bad("The customer is longer than 200 characters.");
  if (!product) return bad("The product is empty.");
  if (product.length > 200) return bad("The product is longer than 200 characters.");
  if (!isRealDate(orderDate) || orderDate < "1900-01-01") return bad(`order_date ${show(orderDate)} is not a date like 2025-03-31.`);
  if (orderDate > today()) return bad(`order_date ${orderDate} is in the future.`);
  if (!/^\d{1,6}$/.test(quantity) || Number(quantity) < 1 || Number(quantity) > MAX_QUANTITY) {
    return bad(`quantity ${show(quantity)} is not a whole number from 1 to ${MAX_QUANTITY}.`);
  }
  if (unitPrice && (!/^\d{1,8}(\.\d{1,2})?$/.test(unitPrice) || Number(unitPrice) > MAX_PRICE)) {
    return bad(`unit_price ${show(unitPrice)} is not a price like 12.50 (no currency sign, at most 2 decimals).`);
  }
  return { row, customer, orderDate, product, quantity: Number(quantity), unitPrice: unitPrice || null };
}
