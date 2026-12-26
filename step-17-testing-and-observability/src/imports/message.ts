import { z } from "zod";

// One message on the import queue: up to 50 CSV rows of one import, in the tenant envelope.
//
// The envelope says which company and user the work belongs to. bulk_import_orders fills it from the
// verified token, never from the CSV. It holds no role on purpose: the consumer reads the role fresh,
// because it may have changed since the import started.

export const ROWS_PER_MESSAGE = 50;

const Cell = z.string().max(201);

export const ImportMessage = z.object({
  tenant: z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string().min(1) }),
  importId: z.uuid(),
  rows: z
    .array(
      z.object({
        row: z.number().int().min(2),
        // null: the row had the wrong number of values.
        cells: z.object({ customer: Cell, order_date: Cell, product: Cell, quantity: Cell, unit_price: Cell }).nullable(),
      }),
    )
    .min(1)
    .max(ROWS_PER_MESSAGE),
});

export type ImportMessage = z.infer<typeof ImportMessage>;
