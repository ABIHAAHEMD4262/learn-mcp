-- 0015: year-end sales reports (step 13, prompts 3 to 5).
--
-- A report is built in the background by a Cloudflare Workflow (src/reports/workflow.ts). The report's
-- ID is also the Workflow run's ID. That gives each run exactly one row here, so a step that runs
-- twice updates the same row and can't make a second report.
--
-- The row also says how the run is going. Cloudflare deletes a finished run's own record after three
-- days on the free plan; this row stays.

CREATE TABLE public.reports (
  org_id        text        NOT NULL CHECK (org_id <> ''),
  report_id     uuid        NOT NULL,
  -- Who started it: a user ID from the verified token, never from tool input.
  created_by    text        NOT NULL CHECK (created_by <> ''),
  report_year   integer     NOT NULL CHECK (report_year BETWEEN 2000 AND 2100),
  -- running:   the Workflow is reading and adding up the orders
  -- ready:     the report is saved and waits for an admin's approval
  -- published: an admin approved it, and the whole company may read it
  -- refused:   the starter or the approver had lost the right to do this
  -- expired:   nobody approved it in time
  -- failed:    a step kept failing, or the run never started
  status        text        NOT NULL DEFAULT 'running'
                            CHECK (status IN ('running', 'ready', 'published', 'refused', 'expired', 'failed')),
  -- What the run is doing now, in plain words. After the end: what it was doing when it ended.
  current_step  text        NOT NULL DEFAULT 'Starting' CHECK (length(current_step) <= 200),
  status_reason text        CHECK (length(status_reason) <= 500),
  -- The finished report: totals by month, product and customer. Small, never the orders themselves.
  report        jsonb,
  approved_by   text        CHECK (approved_by <> ''),
  created_at    timestamptz NOT NULL DEFAULT now(),
  saved_at      timestamptz,
  ended_at      timestamptz,
  PRIMARY KEY (org_id, report_id),
  -- Ended means neither running nor ready, and the other way round.
  CHECK ((status IN ('running', 'ready')) = (ended_at IS NULL)),
  -- A saved report always has its content, and only a saved report can wait for approval or be published.
  CHECK ((report IS NULL) = (saved_at IS NULL)),
  CHECK (status NOT IN ('ready', 'published') OR report IS NOT NULL),
  -- Nothing is published without an approver.
  CHECK (status <> 'published' OR approved_by IS NOT NULL)
);

-- For "my latest report" and "the company's reports", newest first.
CREATE INDEX reports_by_date ON public.reports (org_id, created_at DESC);

-- Like every business table: row-level security forced, the tenant_rows policy from 0008, no TRUNCATE.
ALTER TABLE public.reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_rows ON public.reports FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON public.reports FROM PUBLIC, mcp_connector, neondb_owner;

-- mcp_connector already reads every new table (0007's default privileges). It may also add a report
-- and record how it goes. It can never change whose report it is or which year, or delete one.
GRANT INSERT ON public.reports TO mcp_connector;
GRANT UPDATE (status, current_step, status_reason, report, approved_by, saved_at, ended_at) ON public.reports TO mcp_connector;
