-- 0017: events, saved before they are sent (step 15, prompt 4).
--
-- event_outbox holds what happened in a company: a new order, a month that reached its target. An
-- event is written in the SAME transaction as the order that caused it (src/events/record.ts). So an
-- order that is rolled back leaves no event, and a saved order always has one, even if the server
-- stops right after. Sending comes later, from these rows.
--
-- Apps that ask for new events read these rows too, so they stay after they are sent.
--
-- The monthly target itself is not new: it is monthly_sales_target in company_playbook (0012).

CREATE TABLE public.event_outbox (
  org_id      text        NOT NULL CHECK (org_id <> ''),
  -- The company's own count: 1, 2, 3... An app remembers the last number it saw and asks for what came
  -- after. It is given out under a lock (record.ts), so a lower number can never appear later. It is per
  -- company, so it says nothing about how busy other companies are.
  event_no    bigint      NOT NULL CHECK (event_no > 0),
  -- The same every time the event is sent, so an app can ignore a copy.
  event_id    uuid        NOT NULL,
  name        text        NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  -- Small, and checked against the schema in src/events/definitions.ts before it is written.
  data        jsonb       NOT NULL CHECK (jsonb_typeof(data) = 'object'),
  -- Who caused it, and in which request: user and request IDs from the verified token. Never sent out.
  created_by  text        NOT NULL CHECK (created_by <> ''),
  request_id  text        NOT NULL CHECK (request_id <> ''),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  -- When it was handed to the queue; null until then.
  sent_at     timestamptz,
  PRIMARY KEY (org_id, event_no),
  UNIQUE (org_id, event_id)
);

-- The database's own promise that a month reaches the same target only once.
CREATE UNIQUE INDEX event_outbox_target_once ON public.event_outbox (org_id, (data ->> 'month'), (data ->> 'threshold'))
  WHERE name = 'sales.threshold_reached';

-- For "what still has to be sent". Almost always empty.
CREATE INDEX event_outbox_unsent ON public.event_outbox (org_id, event_no) WHERE sent_at IS NULL;

-- Like every business table: row-level security forced, the tenant_rows policy from 0008, no TRUNCATE.
ALTER TABLE public.event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_rows ON public.event_outbox FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON public.event_outbox FROM PUBLIC, mcp_connector, neondb_owner;

-- mcp_connector already reads every new table (0007's default privileges). It may also add an event
-- and mark it sent. It can never change what an event says, or delete one.
GRANT INSERT ON public.event_outbox TO mcp_connector;
GRANT UPDATE (sent_at) ON public.event_outbox TO mcp_connector;
