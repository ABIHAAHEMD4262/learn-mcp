import { DurableObject } from "cloudflare:workers";

// CompanyEvents: one Durable Object per company (step 15). It knows who wants to hear about this
// company's events, and what each of them still has to be sent.
//
// Why one per company, and not in each person's UserState (step 11)? An event belongs to the whole
// company. Here one call finds every subscriber. With one object per person, each event would first
// need a list of all members and then a call to each of them. The price: this object holds every
// member's subscriptions, so each method checks whose subscription it touches (see NOTES.md).
//
// The events themselves stay in Neon (event_outbox). Nothing here is a business record: if it were all
// lost, apps would subscribe again and carry on from the position they remember.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

// How long a subscription lives unless the app renews it. The app may ask for less, never for more, so
// a forgotten one ends within a day.
export const LIFETIME = { min: 5 * MINUTE, max: 24 * HOUR };
export const MAX_SUBSCRIPTIONS = { perUser: 10, perCompany: 100 };
const VERIFIED_FOR_MS = 24 * HOUR;
// After an app changes its secret, messages are signed with both for this long.
const OLD_SECRET_FOR_MS = 10 * MINUTE;
// The queue gives up after about 10 minutes (cloudflare.config.ts). Anything older was lost on the way.
const DELIVERY_LIFETIME_MS = HOUR;

export type NewSubscription = {
  id: string;
  userId: string;
  name: string;
  url: string;
  secret: string;
  lifetimeMs: number;
  // The number of the last event it should NOT get. Used only when the subscription is new.
  startAfter: number;
};

export type DeliveryStatus = { active: true; lastDeliveryAt: string | null; lastError: string | null; failedSince?: string };

export type SaveResult =
  | { ok: true; created: boolean; expiresAt: string; position: number; status: DeliveryStatus | null }
  | { ok: false; problem: "too_many"; max: number }
  | { ok: false; problem: "not_verified" };

export type PlannedDelivery = { messageId: string; subscriptionId: string; userId: string };

export type OpenDelivery = {
  url: string;
  secrets: string[];
  name: string;
  eventNo: number;
  // Everything up to this number has arrived or been given up, so the app may safely remember it.
  position: number;
};

type SubscriptionRow = {
  id: string;
  user_id: string;
  name: string;
  url: string;
  secret: string;
  old_secret: string | null;
  old_secret_until: number;
  expires_at: number;
  position: number;
  last_delivery_at: number | null;
  last_error: string | null;
  failed_since: number | null;
};

const iso = (ms: number) => new Date(ms).toISOString();

export class CompanyEvents extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS subscriptions (
        id               TEXT    PRIMARY KEY,
        user_id          TEXT    NOT NULL,
        name             TEXT    NOT NULL,             -- the event
        url              TEXT    NOT NULL,
        secret           TEXT    NOT NULL,             -- the app's signing secret: never logged or returned
        old_secret       TEXT,
        old_secret_until INTEGER NOT NULL DEFAULT 0,
        expires_at       INTEGER NOT NULL,             -- milliseconds since 1970, like every time here
        position         INTEGER NOT NULL,             -- the last event number it was given
        last_delivery_at INTEGER,
        last_error       TEXT,
        failed_since     INTEGER
      );
      CREATE TABLE IF NOT EXISTS deliveries (          -- one row per message that hasn't arrived yet
        message_id      TEXT    PRIMARY KEY,
        subscription_id TEXT    NOT NULL,
        event_no        INTEGER NOT NULL,
        queued          INTEGER NOT NULL DEFAULT 0,    -- 1 once its message is on the queue
        created_at      INTEGER NOT NULL,
        UNIQUE (subscription_id, event_no)             -- one event reaches one subscription once
      );
      CREATE TABLE IF NOT EXISTS verified (            -- addresses that said yes, for each person
        user_id TEXT    NOT NULL,
        url     TEXT    NOT NULL,
        until   INTEGER NOT NULL,
        PRIMARY KEY (user_id, url)
      );
    `);
  }

  // Asked before the address is called: is there room, and has it already said yes to this person?
  check(id: string, userId: string, url: string): { verified: boolean; tooMany: number | null } {
    this.removeOld();
    return { verified: this.isVerified(userId, url), tooMany: this.limitReached(id, userId) };
  }

  markVerified(userId: string, url: string): void {
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO verified (user_id, url, until) VALUES (?, ?, ?)", userId, url, Date.now() + VERIFIED_FOR_MS);
  }

  // Makes the subscription, or renews it: the same id means the same person, address and event.
  async subscribe(wanted: NewSubscription): Promise<SaveResult> {
    this.removeOld();
    const sql = this.ctx.storage.sql;
    // Both checked again: other calls may have come in while the address was being asked.
    if (!this.isVerified(wanted.userId, wanted.url)) return { ok: false, problem: "not_verified" };
    const max = this.limitReached(wanted.id, wanted.userId);
    if (max !== null) return { ok: false, problem: "too_many", max };

    const now = Date.now();
    const expiresAt = now + Math.min(LIFETIME.max, Math.max(LIFETIME.min, wanted.lifetimeMs));
    const before = this.find(wanted.id);
    if (!before) {
      sql.exec(
        "INSERT INTO subscriptions (id, user_id, name, url, secret, expires_at, position) VALUES (?, ?, ?, ?, ?, ?, ?)",
        wanted.id, wanted.userId, wanted.name, wanted.url, wanted.secret, expiresAt, wanted.startAfter,
      );
    } else if (before.secret === wanted.secret) {
      sql.exec("UPDATE subscriptions SET expires_at = ? WHERE id = ?", expiresAt, wanted.id);
    } else {
      sql.exec(
        "UPDATE subscriptions SET expires_at = ?, secret = ?, old_secret = secret, old_secret_until = ? WHERE id = ?",
        expiresAt, wanted.secret, now + OLD_SECRET_FOR_MS, wanted.id,
      );
    }
    await this.setNextAlarm();
    return { ok: true, created: !before, expiresAt: iso(expiresAt), position: this.safePosition(wanted.id), status: before ? statusOf(before) : null };
  }

  unsubscribe(id: string, userId: string): boolean {
    this.removeOld();
    if (this.find(id)?.user_id !== userId) return false;
    this.remove(id);
    return true;
  }

  // Someone who is no longer a member: everything of theirs goes.
  removeUser(userId: string): void {
    const ids = this.ctx.storage.sql.exec<{ id: string }>("SELECT id FROM subscriptions WHERE user_id = ?", userId).toArray();
    for (const { id } of ids) this.remove(id);
    this.ctx.storage.sql.exec("DELETE FROM verified WHERE user_id = ?", userId);
  }

  // The event number from which some subscription still needs events, or null if nobody is
  // subscribed: then the database doesn't have to be asked at all.
  readFrom(): number | null {
    this.removeOld();
    return this.ctx.storage.sql.exec<{ low: number | null }>("SELECT min(position) AS low FROM subscriptions").one().low;
  }

  // Works out who gets which of these events, and returns every message still to be put on the queue.
  // `upTo` is the last event number that was read. Each subscription's position moves up to it, so
  // planning the same events twice adds nothing.
  plan(events: { no: number; name: string }[], upTo: number): PlannedDelivery[] {
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      for (const sub of sql.exec<SubscriptionRow>("SELECT * FROM subscriptions WHERE position < ? AND expires_at > ?", upTo, now).toArray()) {
        for (const event of events) {
          if (event.name !== sub.name || event.no <= sub.position) continue;
          // Random, and the same each time this message is tried again.
          const messageId = `msg_${crypto.randomUUID().replaceAll("-", "")}`;
          sql.exec("INSERT OR IGNORE INTO deliveries (message_id, subscription_id, event_no, created_at) VALUES (?, ?, ?, ?)", messageId, sub.id, event.no, now);
        }
        sql.exec("UPDATE subscriptions SET position = ? WHERE id = ?", upTo, sub.id);
      }
      // Also those planned earlier whose message never got onto the queue.
      return sql
        .exec<{ message_id: string; subscription_id: string; user_id: string }>(
          `SELECT d.message_id, d.subscription_id, s.user_id FROM deliveries d JOIN subscriptions s ON s.id = d.subscription_id
           WHERE d.queued = 0 ORDER BY d.event_no`,
        )
        .toArray()
        .map((d) => ({ messageId: d.message_id, subscriptionId: d.subscription_id, userId: d.user_id }));
    });
  }

  markQueued(messageIds: string[]): void {
    for (const id of messageIds) this.ctx.storage.sql.exec("UPDATE deliveries SET queued = 1 WHERE message_id = ?", id);
  }

  // What is needed to send one message, or null when there is nothing left to do: it has already
  // arrived (the queue can hand out a message twice), or the subscription has ended.
  openDelivery(messageId: string, userId: string): OpenDelivery | null {
    this.removeOld();
    const [delivery] = this.ctx.storage.sql
      .exec<{ subscription_id: string; event_no: number }>("SELECT subscription_id, event_no FROM deliveries WHERE message_id = ?", messageId)
      .toArray();
    const sub = delivery && this.find(delivery.subscription_id);
    if (!sub || sub.user_id !== userId) return null;
    const secrets = [sub.secret, ...(sub.old_secret && sub.old_secret_until > Date.now() ? [sub.old_secret] : [])];
    return { url: sub.url, secrets, name: sub.name, eventNo: delivery.event_no, position: this.safePosition(sub.id) };
  }

  // Records how a try went. `done` means no more tries: it arrived (no error), or we gave up.
  recordTry(messageId: string, error: string | null, done: boolean): void {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const [row] = sql.exec<{ subscription_id: string }>("SELECT subscription_id FROM deliveries WHERE message_id = ?", messageId).toArray();
    if (!row) return;
    if (error === null) {
      sql.exec("UPDATE subscriptions SET last_delivery_at = ?, last_error = NULL, failed_since = NULL WHERE id = ?", now, row.subscription_id);
    } else {
      sql.exec("UPDATE subscriptions SET last_error = ?, failed_since = COALESCE(failed_since, ?) WHERE id = ?", error, now, row.subscription_id);
    }
    if (done) sql.exec("DELETE FROM deliveries WHERE message_id = ?", messageId);
  }

  // Every try failed. The last error stays on the subscription, and the app sees it when it renews.
  giveUp(messageId: string): void {
    this.ctx.storage.sql.exec("DELETE FROM deliveries WHERE message_id = ?", messageId);
  }

  // Cleans up when the next subscription runs out, even if nobody calls.
  async alarm(): Promise<void> {
    this.removeOld();
    await this.setNextAlarm();
  }

  private find(id: string): SubscriptionRow | undefined {
    return this.ctx.storage.sql.exec<SubscriptionRow>("SELECT * FROM subscriptions WHERE id = ?", id).toArray()[0];
  }

  private isVerified(userId: string, url: string): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM verified WHERE user_id = ? AND url = ?", userId, url).toArray().length > 0;
  }

  // The limit that stops this subscription, or null if there is room. Renewing one always has room.
  private limitReached(id: string, userId: string): number | null {
    const { mine, all, same } = this.ctx.storage.sql
      .exec<{ mine: number; all: number; same: number }>(
        `SELECT count(*) FILTER (WHERE user_id = ?) AS mine, count(*) AS "all", count(*) FILTER (WHERE id = ?) AS same FROM subscriptions`,
        userId,
        id,
      )
      .one();
    if (same > 0) return null;
    if (mine >= MAX_SUBSCRIPTIONS.perUser) return MAX_SUBSCRIPTIONS.perUser;
    return all >= MAX_SUBSCRIPTIONS.perCompany ? MAX_SUBSCRIPTIONS.perCompany : null;
  }

  // Just before the oldest message still on its way; with none, everything it was given.
  private safePosition(id: string): number {
    return this.ctx.storage.sql
      .exec<{ position: number }>(
        "SELECT COALESCE((SELECT min(event_no) - 1 FROM deliveries WHERE subscription_id = ?1), position) AS position FROM subscriptions WHERE id = ?1",
        id,
      )
      .one().position;
  }

  private remove(id: string): void {
    this.ctx.storage.sql.exec("DELETE FROM deliveries WHERE subscription_id = ?", id);
    this.ctx.storage.sql.exec("DELETE FROM subscriptions WHERE id = ?", id);
  }

  private removeOld(): void {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    for (const { id } of sql.exec<{ id: string }>("SELECT id FROM subscriptions WHERE expires_at <= ?", now).toArray()) this.remove(id);
    sql.exec("DELETE FROM deliveries WHERE created_at <= ?", now - DELIVERY_LIFETIME_MS);
    sql.exec("DELETE FROM verified WHERE until <= ?", now);
  }

  private async setNextAlarm(): Promise<void> {
    const { next } = this.ctx.storage.sql.exec<{ next: number | null }>("SELECT min(expires_at) AS next FROM subscriptions").one();
    if (next !== null) await this.ctx.storage.setAlarm(next);
  }
}

// What the app is told when it renews. We never pause a subscription, so it is always active.
function statusOf(row: SubscriptionRow): DeliveryStatus {
  return {
    active: true,
    lastDeliveryAt: row.last_delivery_at === null ? null : iso(row.last_delivery_at),
    lastError: row.last_error,
    ...(row.failed_since !== null && { failedSince: iso(row.failed_since) }),
  };
}
