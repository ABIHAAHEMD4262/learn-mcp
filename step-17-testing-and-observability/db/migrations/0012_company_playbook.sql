-- 0012: each company's playbook settings (step 10, prompt 5).
--
-- One row per company that has written a playbook: its monthly sales target, what its product terms
-- mean, and its sign-off steps. The server renders the row into that company's company-playbook
-- skill (src/skills/playbook.ts). A company with no row simply has no such skill.
--
-- This text is written by a company's admin and read by a model, so it is stored as plain data and
-- kept small. The tool checks the shape and lengths; the checks here are the second lock, so no
-- other writer can store something large or of the wrong type.
--
-- Like every business table: org_id in the key, row-level security forced, the tenant_rows policy
-- from 0008, and no TRUNCATE. `npm run db:migrate` applies it to every tenant database.

CREATE TABLE public.company_playbook (
  org_id               text          PRIMARY KEY,
  -- In the company's own currency (company_settings). NULL: no target set.
  monthly_sales_target numeric(14,2) CHECK (monthly_sales_target > 0),
  -- [{"term": "...", "meaning": "..."}, ...]
  product_terms        jsonb         NOT NULL DEFAULT '[]'
                       CHECK (jsonb_typeof(product_terms) = 'array' AND length(product_terms::text) <= 6000),
  -- ["...", "..."], in order
  sign_off_steps       jsonb         NOT NULL DEFAULT '[]'
                       CHECK (jsonb_typeof(sign_off_steps) = 'array' AND length(sign_off_steps::text) <= 4000),
  updated_at           timestamptz   NOT NULL DEFAULT now(),
  -- Who changed it last: a user ID from the verified token, never from tool input.
  updated_by           text
);

ALTER TABLE public.company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbook FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_rows ON public.company_playbook FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON public.company_playbook FROM PUBLIC, mcp_connector, neondb_owner;

-- mcp_connector already reads every new table (0007's default privileges). It may also add its
-- company's row and change the playbook columns, never org_id, and never delete. The admin-only
-- check is in the tool; the policy makes sure the row is always the caller's own company's.
GRANT INSERT ON public.company_playbook TO mcp_connector;
GRANT UPDATE (monthly_sales_target, product_terms, sign_off_steps, updated_at, updated_by)
  ON public.company_playbook TO mcp_connector;
