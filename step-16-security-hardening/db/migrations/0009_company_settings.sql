-- 0009: each company's own settings (step 07, prompt 5).
--
-- One row per company: the currency its reports use, the month its fiscal year starts, and the
-- sales threshold it wants to watch (for example, orders above this amount are "large"). Settings,
-- not code: every company gets the same server and the same tools, with its own values (book
-- lesson 19.11). A company with no row uses the defaults below.
--
-- Like every business table: org_id in the key, row-level security forced, the tenant_rows policy
-- from 0008, and no TRUNCATE. It is applied to every tenant database by `npm run db:migrate`, so an
-- enterprise company's settings live in its own database, next to its own data.
--
-- The Worker reads it through forTenant and caches it in Workers KV under org:<orgId>:settings.

CREATE TABLE public.company_settings (
  org_id                  text          PRIMARY KEY,
  currency                char(3)       NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month smallint      NOT NULL DEFAULT 1 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold         numeric(12,2) NOT NULL DEFAULT 1000 CHECK (sales_threshold >= 0),
  updated_at              timestamptz   NOT NULL DEFAULT now(),
  -- Who changed it last: a user ID from the verified token, never from tool input.
  updated_by              text
);

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_rows ON public.company_settings FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON public.company_settings FROM PUBLIC, mcp_connector, neondb_owner;

-- mcp_connector already reads every new table (0007's default privileges). It may also add its
-- company's row and change the setting columns, never org_id, and never delete. The admin-only
-- check is in the tool; the policy makes sure the row is always the caller's own company's.
GRANT INSERT ON public.company_settings TO mcp_connector;
GRANT UPDATE (currency, fiscal_year_start_month, sales_threshold, updated_at, updated_by)
  ON public.company_settings TO mcp_connector;
