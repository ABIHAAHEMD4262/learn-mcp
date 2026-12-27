-- 0016: what a sales report needs to be an MCP task (step 14, prompts 3 and 4).
--
-- A task's ID is the report's ID, which is also the Workflow run's ID. So a task needs no table of its
-- own: this row is what tasks/get reads, and any copy of the Worker can read it.

ALTER TABLE public.reports
  -- generate_sales_report covers any months, not only a calendar year. These are the first and the last
  -- day, both included. NULL: the whole of report_year, as in every start_sales_report report.
  ADD COLUMN period_from  date,
  ADD COLUMN period_to    date,
  -- How many orders the period holds, for the question a big report asks before it runs.
  ADD COLUMN orders_found integer     CHECK (orders_found >= 0),
  -- When anything about the report last changed: the task's lastUpdatedAt.
  ADD COLUMN updated_at   timestamptz NOT NULL DEFAULT now(),
  ADD CONSTRAINT reports_period_check CHECK (
    (period_from IS NULL AND period_to IS NULL)
    OR (period_from IS NOT NULL AND period_to IS NOT NULL AND period_from <= period_to
        AND extract(year FROM period_from) = report_year)
  );

-- Two more states:
--   waiting:   a big report waits for the person who started it to say yes
--   cancelled: stopped before it was built, by a person or because nobody answered in time
ALTER TABLE public.reports
  DROP CONSTRAINT reports_status_check,
  ADD CONSTRAINT reports_status_check
    CHECK (status IN ('running', 'waiting', 'ready', 'published', 'refused', 'expired', 'failed', 'cancelled')),
  -- Ended means neither running, waiting nor ready, and the other way round. (Postgres itself named
  -- 0015's version of this rule reports_check.)
  DROP CONSTRAINT reports_check,
  ADD CONSTRAINT reports_ended_check
    CHECK ((status IN ('running', 'waiting', 'ready')) = (ended_at IS NULL)),
  -- A report that was cancelled was never built.
  ADD CONSTRAINT reports_cancelled_check CHECK (status <> 'cancelled' OR report IS NULL);

-- mcp_connector may record these two. It still can't change whose report it is, or which months.
GRANT UPDATE (orders_found, updated_at) ON public.reports TO mcp_connector;
