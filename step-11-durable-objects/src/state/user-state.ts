import { DurableObject } from "cloudflare:workers";

// UserState: one Durable Object per signed-in user per company (step 11). It holds the small,
// short-lived state that must be exact: the draft order being built over several tool calls (and,
// from prompt 5, the count behind the write limit). Finished orders are business records and live
// in Neon, never here.
//
// Every call for one user reaches the same object, and it runs one piece of synchronous code at a
// time. So a method that reads and writes storage with no `await` in between can't be interrupted
// by another call.
//
// Nothing is kept in class fields: the object can be removed from memory at any moment when no
// requests arrive. Its SQLite storage survives that; its memory doesn't.
//
// It never learns whose state it holds from its callers. The name it is reached by
// (src/state/index.ts) decides that.

export const MAX_DRAFT_LINES = 50; // the same limit as create_order

export type DraftLine = { product: string; quantity: number };

export type Draft = {
  draftId: string;
  customer: string | null;
  orderDate: string | null;
  lines: DraftLine[];
  updatedAt: string;
};

export type DraftChange = {
  customer?: string | undefined;
  orderDate?: string | undefined;
  items: DraftLine[];
};

// Expected problems come back as values, not thrown errors: a custom error class doesn't survive
// the trip from the object back to the Worker.
export type DraftChangeResult = { ok: true; draft: Draft } | { ok: false; problem: "too_many_lines" };

export class UserState extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Runs each time the object wakes up. sql.exec is synchronous, so the tables exist before the
    // first call is handled.
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS draft (
        only_row   INTEGER PRIMARY KEY CHECK (only_row = 1), -- one draft per user at a time
        draft_id   TEXT    NOT NULL,
        customer   TEXT,
        order_date TEXT,
        updated_at INTEGER NOT NULL                          -- milliseconds since 1970
      );
      CREATE TABLE IF NOT EXISTS draft_lines (
        line_no     INTEGER PRIMARY KEY AUTOINCREMENT,       -- keeps the order they were added in
        product_key TEXT    NOT NULL UNIQUE,                 -- lower case: one line per product
        product     TEXT    NOT NULL,
        quantity    INTEGER NOT NULL CHECK (quantity > 0)
      );
    `);
  }

  // The current draft, or null if there isn't one.
  viewDraft(): Draft | null {
    return this.readDraft();
  }

  // Starts a draft if there is none, then sets what was given. A quantity REPLACES the product's
  // earlier quantity rather than adding to it, so a call that is sent twice can't double an order.
  addToDraft(change: DraftChange): DraftChangeResult {
    const sql = this.ctx.storage.sql;
    // All or nothing: if the draft would get too long, none of the change is kept.
    return this.ctx.storage.transactionSync((): DraftChangeResult => {
      const keys = new Set(sql.exec<{ product_key: string }>("SELECT product_key FROM draft_lines").toArray().map((r) => r.product_key));
      for (const item of change.items) keys.add(item.product.toLowerCase());
      if (keys.size > MAX_DRAFT_LINES) return { ok: false, problem: "too_many_lines" };

      sql.exec(
        `INSERT INTO draft (only_row, draft_id, customer, order_date, updated_at) VALUES (1, ?, ?, ?, ?)
         ON CONFLICT (only_row) DO UPDATE SET
           customer   = COALESCE(excluded.customer, customer),
           order_date = COALESCE(excluded.order_date, order_date),
           updated_at = excluded.updated_at`,
        crypto.randomUUID(), // used only when this call starts a new draft
        change.customer ?? null,
        change.orderDate ?? null,
        Date.now(),
      );
      for (const item of change.items) {
        sql.exec(
          `INSERT INTO draft_lines (product_key, product, quantity) VALUES (?, ?, ?)
           ON CONFLICT (product_key) DO UPDATE SET product = excluded.product, quantity = excluded.quantity`,
          item.product.toLowerCase(),
          item.product,
          item.quantity,
        );
      }
      return { ok: true, draft: this.readDraft()! };
    });
  }

  private readDraft(): Draft | null {
    const sql = this.ctx.storage.sql;
    const [row] = sql
      .exec<{ draft_id: string; customer: string | null; order_date: string | null; updated_at: number }>(
        "SELECT draft_id, customer, order_date, updated_at FROM draft",
      )
      .toArray();
    if (!row) return null;
    const lines = sql.exec<DraftLine>("SELECT product, quantity FROM draft_lines ORDER BY line_no").toArray();
    return {
      draftId: row.draft_id,
      customer: row.customer,
      orderDate: row.order_date,
      lines,
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }
}
