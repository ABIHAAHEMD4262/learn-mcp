import { DurableObject } from "cloudflare:workers";

// UserState: one Durable Object per signed-in user per company (step 11). It holds the small,
// short-lived state that must be exact: the draft order being built over several tool calls, the count
// behind the write limit, and which confirmations were already used (step 16). Finished orders are business records and live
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

// The write limit: at most this many write-tool calls per user in any stretch of this length.
export const WRITE_LIMIT = { calls: 20, windowMs: 60_000 };

// Reading has limits too (step 16). A person who asks and reads never gets near them; a loop does.
// "search" is lower, because each search runs an AI model.
export const READ_LIMITS = { read: { calls: 120, windowMs: 60_000 }, search: { calls: 30, windowMs: 60_000 } };
export type ReadKind = keyof typeof READ_LIMITS;

export type WriteCount = { allowed: true } | { allowed: false; retryAfterSeconds: number };

// A draft nobody has changed or tried to submit for this long is cleared by the object's alarm.
export const DRAFT_LIFETIME_MS = 24 * 60 * 60 * 1000;

export const MAX_DRAFT_LINES = 50; // the same limit as create_order

export type DraftLine = { product: string; quantity: number };

export type Draft = {
  draftId: string;
  customer: string | null;
  orderDate: string | null;
  lines: DraftLine[];
  updatedAt: string;
  // A submit has started and hasn't finished. The draft can't be changed until it does.
  submitStarted: boolean;
};

// A quantity of 0 removes the product.
export type DraftChange = {
  customer?: string | undefined;
  orderDate?: string | undefined;
  items: DraftLine[];
};

// Expected problems come back as values, not thrown errors: a custom error class doesn't survive
// the trip from the object back to the Worker.
export type DraftChangeResult = { ok: true; draft: Draft } | { ok: false; problem: "too_many_lines" | "submit_started" };
export type BeginSubmitResult =
  | { ok: true; draft: Draft }
  | { ok: false; problem: "no_draft" }
  | { ok: false; problem: "incomplete"; missing: string[] };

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
        updated_at INTEGER NOT NULL,                         -- milliseconds since 1970
        submitting INTEGER NOT NULL DEFAULT 0                -- 1 while submit_draft saves the order
      );
      CREATE TABLE IF NOT EXISTS draft_lines (
        line_no     INTEGER PRIMARY KEY AUTOINCREMENT,       -- keeps the order they were added in
        product_key TEXT    NOT NULL UNIQUE,                 -- lower case: one line per product
        product     TEXT    NOT NULL,
        quantity    INTEGER NOT NULL CHECK (quantity > 0)
      );
      CREATE TABLE IF NOT EXISTS write_calls (
        called_at INTEGER NOT NULL                           -- one row per write in the last minute
      );
      CREATE TABLE IF NOT EXISTS read_calls (
        kind      TEXT    NOT NULL,                          -- read or search
        called_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS used_confirmations (
        id         TEXT    PRIMARY KEY,
        forget_at  INTEGER NOT NULL                          -- the confirmation has expired by then
      );
    `);
  }

  // Counts one write-tool call, or refuses it if this user has already made 20 in the last 60
  // seconds. It looks back 60 seconds from now rather than counting per clock minute, which would let
  // 40 calls through around the turn of a minute.
  //
  // There is no `await` here, so two calls can never both read "19" and both go ahead. That is why
  // the count lives in a Durable Object and not in KV.
  countWrite(): WriteCount {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    sql.exec("DELETE FROM write_calls WHERE called_at <= ?", now - WRITE_LIMIT.windowMs);
    const { used, oldest } = sql
      .exec<{ used: number; oldest: number | null }>("SELECT count(*) AS used, min(called_at) AS oldest FROM write_calls")
      .one();
    if (used >= WRITE_LIMIT.calls && oldest !== null) {
      // A place comes free when the oldest call is 60 seconds old. Refused calls aren't counted, so
      // trying too early never makes the wait longer.
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((oldest + WRITE_LIMIT.windowMs - now) / 1000)) };
    }
    sql.exec("INSERT INTO write_calls (called_at) VALUES (?)", now);
    return { allowed: true };
  }

  // The same for a tool that only reads. The two counts are separate, so reading a lot never stops a
  // person from saving something.
  countRead(kind: ReadKind): WriteCount {
    const sql = this.ctx.storage.sql;
    const { calls, windowMs } = READ_LIMITS[kind];
    const now = Date.now();
    sql.exec("DELETE FROM read_calls WHERE kind = ? AND called_at <= ?", kind, now - windowMs);
    const { used, oldest } = sql
      .exec<{ used: number; oldest: number | null }>("SELECT count(*) AS used, min(called_at) AS oldest FROM read_calls WHERE kind = ?", kind)
      .one();
    if (used >= calls && oldest !== null) return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((oldest + windowMs - now) / 1000)) };
    sql.exec("INSERT INTO read_calls (kind, called_at) VALUES (?, ?)", kind, now);
    return { allowed: true };
  }

  // Uses up one confirmation. The answer is true once, and false every time after that. Like
  // countWrite, it has no `await`, so two calls at the same moment can't both get true.
  useConfirmation(id: string, lifetimeMs: number): boolean {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    // An expired confirmation is refused by its seal, so it need not be remembered.
    sql.exec("DELETE FROM used_confirmations WHERE forget_at <= ?", now);
    if (sql.exec("SELECT 1 FROM used_confirmations WHERE id = ?", id).toArray().length > 0) return false;
    sql.exec("INSERT INTO used_confirmations (id, forget_at) VALUES (?, ?)", id, now + lifetimeMs);
    return true;
  }

  // The current draft, or null if there isn't one.
  viewDraft(): Draft | null {
    return this.readDraft();
  }

  // Starts a draft if there is none, then sets what was given. A quantity REPLACES the product's
  // earlier quantity rather than adding to it, so a call that is sent twice can't double an order.
  async addToDraft(change: DraftChange): Promise<DraftChangeResult> {
    const sql = this.ctx.storage.sql;
    // All or nothing: if the draft would get too long, none of the change is kept.
    const result = this.ctx.storage.transactionSync((): DraftChangeResult => {
      if (this.readDraft()?.submitStarted) return { ok: false, problem: "submit_started" };

      const keys = new Set(sql.exec<{ product_key: string }>("SELECT product_key FROM draft_lines").toArray().map((r) => r.product_key));
      for (const item of change.items) {
        if (item.quantity === 0) keys.delete(item.product.toLowerCase());
        else keys.add(item.product.toLowerCase());
      }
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
        if (item.quantity === 0) {
          sql.exec("DELETE FROM draft_lines WHERE product_key = ?", item.product.toLowerCase());
          continue;
        }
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
    if (result.ok) await this.restartClock();
    return result;
  }

  // Throws the whole draft away. The next one gets a new draft ID.
  clearDraft(): { cleared: boolean; submitStarted: boolean } {
    const draft = this.readDraft();
    this.deleteDraft();
    return { cleared: draft !== null, submitStarted: draft?.submitStarted ?? false };
  }

  // submit_draft, in three moves: beginSubmit freezes the draft; the Worker saves the order in Neon;
  // then finishSubmit clears the draft, or reopenDraft lets the user fix it. The object doesn't call
  // Neon itself: while it waited, other calls for this user could slip in between.
  //
  // A draft whose submit was cut off stays frozen, and beginSubmit hands the same draft out again,
  // with the same ID, so the retry can find an order that was already saved.
  async beginSubmit(): Promise<BeginSubmitResult> {
    const draft = this.readDraft();
    if (!draft) return { ok: false, problem: "no_draft" };
    const missing = [...(draft.customer ? [] : ["a customer"]), ...(draft.lines.length > 0 ? [] : ["at least one product"])];
    if (missing.length > 0) return { ok: false, problem: "incomplete", missing };
    // Trying to submit counts as touching the draft. Otherwise the alarm could clear it while the order
    // is being saved, or before a submit that was cut off is tried again.
    this.ctx.storage.sql.exec("UPDATE draft SET submitting = 1, updated_at = ?", Date.now());
    await this.restartClock();
    return { ok: true, draft };
  }

  // Both name the draft they mean, so a late call can never touch a newer draft.
  reopenDraft(draftId: string): void {
    this.ctx.storage.sql.exec("UPDATE draft SET submitting = 0 WHERE draft_id = ?", draftId);
  }

  finishSubmit(draftId: string): void {
    if (this.readDraft()?.draftId === draftId) this.deleteDraft();
  }

  // Cloudflare calls this when the alarm rings, even if no request has come for hours: it wakes the
  // object just for this. An alarm can ring late, or twice, so it trusts the stored time and not the
  // fact that it rang. After it, the object sleeps again with nothing set.
  async alarm(): Promise<void> {
    const draft = this.readDraft();
    if (!draft) return; // submitted or cleared in the meantime
    const expiresAt = Date.parse(draft.updatedAt) + DRAFT_LIFETIME_MS;
    if (Date.now() < expiresAt) {
      await this.ctx.storage.setAlarm(expiresAt);
      return;
    }
    this.deleteDraft();
  }

  // An object has only one alarm, so setting it again moves it: each change starts 24 new hours.
  private async restartClock(): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now() + DRAFT_LIFETIME_MS);
  }

  private deleteDraft(): void {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM draft_lines");
      this.ctx.storage.sql.exec("DELETE FROM draft");
    });
  }

  private readDraft(): Draft | null {
    const sql = this.ctx.storage.sql;
    const [row] = sql
      .exec<{ draft_id: string; customer: string | null; order_date: string | null; updated_at: number; submitting: number }>(
        "SELECT draft_id, customer, order_date, updated_at, submitting FROM draft",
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
      submitStarted: row.submitting === 1,
    };
  }
}
