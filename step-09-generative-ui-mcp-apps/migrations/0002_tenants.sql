-- 0002: which isolation tier each company is on (step 07, TENANCY.md).
--
-- It lives here in D1, next to Better Auth's organization and member tables, and not in Neon:
-- the server must know a company's tier before it can choose which Neon database to open, and a
-- Neon table under row-level security can only be read once a company is set on a database
-- already chosen. The tenant module (src/tenant/) reads this row on every request, together with
-- the membership check.
--
-- A company with no row here is on the shared tier. An enterprise company names the Hyperdrive
-- binding of its own database (used by the tenant router from prompt 4).
create table "tenants" (
  "org_id" text not null primary key references "organization" ("id") on delete cascade,
  "tier" text not null default 'shared' check ("tier" in ('shared', 'enterprise')),
  "database_binding" text,
  "createdAt" date not null default current_timestamp,
  -- Shared companies use the shared database, so they name none; enterprise companies must.
  check (("tier" = 'shared' and "database_binding" is null) or ("tier" = 'enterprise' and "database_binding" is not null))
);
