import { forTenant } from "../db/database";
import type { TenantContext } from "../tenant";
import { type EventName, EventOccurrence } from "./definitions";

// Reads a company's events from the outbox. Row-level security shows only the caller's company's rows.

type Row = { event_no: string; event_id: string; name: string; data: unknown; occurred_at: Date | string };

export type StoredEvent = { no: number; event: EventOccurrence };

function toStored(row: Row): StoredEvent {
  return {
    no: Number(row.event_no),
    event: EventOccurrence.parse({ eventId: row.event_id, name: row.name, timestamp: new Date(row.occurred_at).toISOString(), data: row.data }),
  };
}

// The company's last event number, and the last one that is older than $2 milliseconds.
const POSITIONS_SQL = `
  SELECT COALESCE(max(event_no), 0) AS last,
         COALESCE(max(event_no) FILTER (WHERE occurred_at < now() - $2::float8 * interval '1 millisecond'), 0) AS too_old
  FROM event_outbox WHERE org_id = $1`;

const AFTER_SQL = `
  SELECT event_no, event_id, name, data, occurred_at FROM event_outbox
  WHERE org_id = $1 AND name = $2 AND event_no > $3
  ORDER BY event_no LIMIT $4`;

export type EventPage = {
  events: StoredEvent[];
  // Where the next read should start.
  position: number;
  // Some events after the given position were left out on purpose, or the position made no sense.
  truncated: boolean;
  hasMore: boolean;
};

// The events of one kind after a position. A null position means "from now on": no events, just the
// position to start from.
export async function readEventsAfter(
  tenant: Pick<TenantContext, "orgId" | "tier">,
  name: EventName,
  after: number | null,
  { limit, maxAgeMs }: { limit: number; maxAgeMs?: number | undefined },
): Promise<EventPage> {
  return forTenant(tenant, async (query) => {
    const [row] = await query<{ last: string; too_old: string }>(POSITIONS_SQL, [tenant.orgId, maxAgeMs ?? null]);
    const last = Number(row?.last ?? 0);
    // A position from the future belongs to other data (another company's connection, a restored
    // database). Start again from now, and say so.
    if (after === null || after > last) return { events: [], position: last, truncated: after !== null, hasMore: false };

    const from = Math.max(after, Number(row?.too_old ?? 0));
    const rows = await query<Row>(AFTER_SQL, [tenant.orgId, name, from, limit + 1]); // one extra: is there more?
    const events = rows.slice(0, limit).map(toStored);
    const hasMore = rows.length > limit;
    // With nothing left to read, move past the other kind's events too. `last` was read first, so an
    // event saved in between is never skipped: it is either in this page or after `last`.
    const position = hasMore ? events.at(-1)!.no : Math.max(last, events.at(-1)?.no ?? 0);
    return { events, position, truncated: from > after, hasMore };
  });
}

const NEW_SQL = `
  SELECT event_no, name FROM event_outbox WHERE org_id = $1 AND event_no > $2 ORDER BY event_no LIMIT $3`;

// The numbers and names of all new events, whatever their kind. `upTo` is the last number read.
export async function readNewEvents(tenant: Pick<TenantContext, "orgId" | "tier">, after: number, limit: number) {
  const rows = await forTenant(tenant, (query) => query<{ event_no: string; name: string }>(NEW_SQL, [tenant.orgId, after, limit + 1]));
  const events = rows.slice(0, limit).map((r) => ({ no: Number(r.event_no), name: r.name }));
  return { events, upTo: events.at(-1)?.no ?? after, hasMore: rows.length > limit };
}

const ONE_SQL = `
  SELECT event_no, event_id, name, data, occurred_at FROM event_outbox WHERE org_id = $1 AND event_no = $2`;

export async function readEvent(tenant: Pick<TenantContext, "orgId" | "tier">, no: number): Promise<EventOccurrence | null> {
  const [row] = await forTenant(tenant, (query) => query<Row>(ONE_SQL, [tenant.orgId, no]));
  return row ? toStored(row).event : null;
}

// A new subscription can ask for past events, but for no more than this many: each one is a call to
// the app. One that needs more can ask with events/poll.
export const MAX_REPLAY = 100;

const REPLAY_SQL = `
  SELECT event_no FROM event_outbox WHERE org_id = $1 AND name = $2 ORDER BY event_no DESC OFFSET $3 LIMIT 1`;

// The number after which a new subscription starts. Without a cursor: from now on.
export async function startingPoint(
  tenant: Pick<TenantContext, "orgId" | "tier">,
  name: EventName,
  after: number | null,
  maxAgeMs: number | undefined,
): Promise<{ position: number; truncated: boolean }> {
  return forTenant(tenant, async (query) => {
    const [row] = await query<{ last: string; too_old: string }>(POSITIONS_SQL, [tenant.orgId, maxAgeMs ?? null]);
    const last = Number(row?.last ?? 0);
    if (after === null || after > last) return { position: last, truncated: after !== null };
    const [tooMany] = await query<{ event_no: string }>(REPLAY_SQL, [tenant.orgId, name, MAX_REPLAY]);
    const position = Math.max(after, Number(row?.too_old ?? 0), Number(tooMany?.event_no ?? 0));
    return { position, truncated: position > after };
  });
}

const RECENT_SQL = `
  SELECT event_no, event_id, name, data, occurred_at FROM event_outbox
  WHERE org_id = $1 AND ($2::text IS NULL OR name = $2) ORDER BY event_no DESC LIMIT $3`;

const SINCE_SQL = `
  SELECT event_no, event_id, name, data, occurred_at FROM event_outbox
  WHERE org_id = $1 AND ($2::text IS NULL OR name = $2) AND event_no > $3 ORDER BY event_no LIMIT $4`;

export type RecentEvents = { events: EventOccurrence[]; cursor: string; hasMore: boolean };

// For list_recent_events. Without a position: the latest events, newest first. With one: what came after
// it, oldest first, so that several calls in a row miss nothing.
export async function readRecentEvents(tenant: TenantContext, name: EventName | null, after: number | null, limit: number): Promise<RecentEvents> {
  return forTenant(tenant, async (query) => {
    const [row] = await query<{ last: string }>(POSITIONS_SQL, [tenant.orgId, null]);
    const last = Number(row?.last ?? 0);
    if (after === null) {
      const rows = await query<Row>(RECENT_SQL, [tenant.orgId, name, limit]);
      return { events: rows.map((r) => toStored(r).event), cursor: String(Math.max(last, Number(rows[0]?.event_no ?? 0))), hasMore: false };
    }
    const rows = await query<Row>(SINCE_SQL, [tenant.orgId, name, after, limit + 1]);
    const page = rows.slice(0, limit).map(toStored);
    const hasMore = rows.length > limit;
    const end = page.at(-1)?.no ?? 0;
    return { events: page.map((e) => e.event), cursor: String(hasMore ? end : Math.max(last, end)), hasMore };
  });
}
