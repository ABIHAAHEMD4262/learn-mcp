import { env } from "cloudflare:workers";
import { z } from "zod";
import { type Query, forTenant } from "../db/database";
import { type TenantContext, tenantKey } from "../tenant";

// Each company's settings: stored in Neon (company_settings, db/migrations/0009) under row-level
// security, and cached in Workers KV under the company's own key, org:<orgId>:settings.
//
// Why a cache: settings are read far more often than they change. Why KV: it is fast to read
// everywhere and fine with being briefly out of date (book: KV is for small, read-mostly data).
// Why the company in the key: a shared key such as "settings" would hand the first company's
// settings to every other company (step 7 practice question 3).
//
// After an update the key is deleted, so the next read goes to Neon. KV is eventually consistent:
// another Cloudflare location may still serve the old value for up to about a minute.

export const CompanySettings = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/).describe("ISO 4217 currency code for reports, such as USD or PKR."),
  fiscalYearStartMonth: z.number().int().min(1).max(12).describe("The month the fiscal year starts, 1 (January) to 12 (December)."),
  salesThreshold: z.number().min(0).describe("Orders at or above this amount count as large sales."),
  updatedAt: z.string().nullable().describe("When the settings last changed, as an ISO 8601 timestamp; null if never."),
});
export type CompanySettings = z.infer<typeof CompanySettings>;

export type SettingsChanges = Partial<Pick<CompanySettings, "currency" | "fiscalYearStartMonth" | "salesThreshold">>;

// A company that has never changed its settings uses these (the same as 0009's column defaults).
export const DEFAULT_SETTINGS: CompanySettings = { currency: "USD", fiscalYearStartMonth: 1, salesThreshold: 1000, updatedAt: null };

// Long enough to save most reads, short enough that a missed delete heals itself.
const CACHE_TTL_SECONDS = 300;

type SettingsRow = { currency: string; fiscal_year_start_month: number; sales_threshold: number; updated_at: Date | string };

const SELECT_SETTINGS = `
  SELECT currency, fiscal_year_start_month, sales_threshold::float8 AS sales_threshold, updated_at
  FROM company_settings WHERE org_id = $1`;

function fromRow(row: SettingsRow | undefined): CompanySettings {
  if (!row) return DEFAULT_SETTINGS;
  return {
    currency: row.currency.trim(),
    fiscalYearStartMonth: Number(row.fiscal_year_start_month),
    salesThreshold: Number(row.sales_threshold),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

async function readRow(query: Query, orgId: string): Promise<CompanySettings> {
  const [row] = await query<SettingsRow>(SELECT_SETTINGS, [orgId]);
  return fromRow(row);
}

export function settingsKey(tenant: Pick<TenantContext, "orgId">): string {
  return tenantKey(tenant, "settings");
}

// The company's settings, from the cache when it has them. A cached value that no longer matches
// the shape (for example after a code change) is ignored and replaced.
export async function getSettings(tenant: TenantContext): Promise<{ settings: CompanySettings; cached: boolean }> {
  const key = settingsKey(tenant);
  const hit = CompanySettings.safeParse(await env.CONFIG.get(key, "json"));
  if (hit.success) return { settings: hit.data, cached: true };

  const settings = await forTenant(tenant, (query) => readRow(query, tenant.orgId));
  await env.CONFIG.put(key, JSON.stringify(settings), { expirationTtl: CACHE_TTL_SECONDS });
  return { settings, cached: false };
}

// The currency beside every amount a sales tool returns, so nobody has to ask for the settings too (step 17).
// It is read in the sales query's own transaction, so an answer never needs a second connection.
export const Currency = z.string().describe("The currency of every amount in this result, such as USD or PKR.");
export const currencyOf = async (query: Query, orgId: string): Promise<string> => (await readRow(query, orgId)).currency;

// Changes some settings for the company, in one transaction, then clears the cache. The caller
// (the tool) has already checked that the user is an admin; the policy makes sure only this
// company's row can be written.
export async function updateSettings(tenant: TenantContext, changes: SettingsChanges): Promise<CompanySettings> {
  const updated = await forTenant(
    tenant,
    async (query) => {
      // A setting that wasn't given keeps its current value.
      const current = await readRow(query, tenant.orgId);
      const next = {
        currency: changes.currency ?? current.currency,
        fiscalYearStartMonth: changes.fiscalYearStartMonth ?? current.fiscalYearStartMonth,
        salesThreshold: changes.salesThreshold ?? current.salesThreshold,
      };
      const [row] = await query<SettingsRow>(
        `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_at, updated_by)
         VALUES ($1, $2, $3, $4, now(), $5)
         ON CONFLICT (org_id) DO UPDATE SET
           currency = EXCLUDED.currency,
           fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
           sales_threshold = EXCLUDED.sales_threshold,
           updated_at = EXCLUDED.updated_at,
           updated_by = EXCLUDED.updated_by
         RETURNING currency, fiscal_year_start_month, sales_threshold::float8 AS sales_threshold, updated_at`,
        [tenant.orgId, next.currency, next.fiscalYearStartMonth, next.salesThreshold, tenant.userId],
      );
      return fromRow(row);
    },
    "write",
  );
  // Only after the commit: clearing first could let a read in between cache the old value.
  await env.CONFIG.delete(settingsKey(tenant));
  return updated;
}
