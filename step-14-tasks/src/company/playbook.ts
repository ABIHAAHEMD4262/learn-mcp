import { z } from "zod";
import { type Query, forTenant } from "../db/database";
import type { TenantContext } from "../tenant";
import { DEFAULT_SETTINGS } from "./settings";

// Each company's playbook settings: stored in Neon (company_playbook, db/migrations/0012) under
// row-level security, and rendered into that company's company-playbook skill (src/skills/playbook.ts).
//
// Not cached in KV, unlike company settings. A client compares a skill's digest with the file it
// reads, so an old copy from a cache could make the two disagree, and skills are read rarely.

// An admin writes this text and every member's model reads it, so it is kept short and to one line,
// and hidden characters (control, zero-width, text-direction and "tag" characters) are refused:
// they could carry instructions that the admin reviewing the text can't see.
const HIDDEN = /[\p{Cc}\u200B\u2028\u2029\u202A-\u202E\u2060-\u2069\uFEFF\u{E0000}-\u{E007F}]/u;

const line = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((text) => !HIDDEN.test(text), { message: "Use one line of plain text: no line breaks, tabs or hidden characters." });

export const ProductTerm = z.object({
  term: line(40).describe("A word or phrase the company uses, such as 'case' or 'A-grade'. At most 40 characters."),
  meaning: line(200).describe("What it means at this company. At most 200 characters."),
});

export const MonthlySalesTarget = z.number().positive().max(999_999_999_999);
export const ProductTerms = z.array(ProductTerm).max(10);
export const SignOffSteps = z.array(line(160)).max(8);

export const CompanyPlaybook = z.object({
  currency: z.string().describe("The company's currency, from its settings. The target is in this currency."),
  monthlySalesTarget: MonthlySalesTarget.nullable().describe("The company's revenue target for one month; null if none is set."),
  productTerms: ProductTerms.describe("What the company's own product terms mean."),
  signOffSteps: SignOffSteps.describe("Who or what must approve a monthly sales review, in order."),
});
export type CompanyPlaybook = z.infer<typeof CompanyPlaybook>;

export type PlaybookChanges = Partial<Omit<CompanyPlaybook, "currency">>;

type PlaybookRow = { currency: string | null; monthly_sales_target: number | null; product_terms: unknown; sign_off_steps: unknown };

// The currency comes from the company's settings, in the same transaction.
const SELECT_PLAYBOOK = `
  SELECT s.currency, p.monthly_sales_target::float8 AS monthly_sales_target, p.product_terms, p.sign_off_steps
  FROM company_playbook p LEFT JOIN company_settings s ON s.org_id = p.org_id
  WHERE p.org_id = $1`;

async function readRow(query: Query, orgId: string): Promise<CompanyPlaybook | null> {
  const [row] = await query<PlaybookRow>(SELECT_PLAYBOOK, [orgId]);
  if (!row) return null;
  // Parsed again on the way out: what reaches a model is always inside the limits above, even if
  // something other than the tool wrote the row.
  return CompanyPlaybook.parse({
    currency: row.currency?.trim() ?? DEFAULT_SETTINGS.currency,
    monthlySalesTarget: row.monthly_sales_target,
    productTerms: row.product_terms,
    signOffSteps: row.sign_off_steps,
  });
}

// The company's playbook, or null if no admin has written one.
export function getPlaybook(tenant: TenantContext): Promise<CompanyPlaybook | null> {
  return forTenant(tenant, (query) => readRow(query, tenant.orgId));
}

// Changes some parts of the playbook, in one transaction. A part that wasn't given stays as it is.
// The caller (the tool) has already checked that the user is an admin; the policy makes sure only
// this company's row can be written.
export function updatePlaybook(tenant: TenantContext, changes: PlaybookChanges): Promise<CompanyPlaybook> {
  return forTenant(
    tenant,
    async (query) => {
      const current = await readRow(query, tenant.orgId);
      // null means "clear the target", so only undefined falls back to the current value.
      const target = changes.monthlySalesTarget === undefined ? (current?.monthlySalesTarget ?? null) : changes.monthlySalesTarget;
      await query(
        `INSERT INTO company_playbook (org_id, monthly_sales_target, product_terms, sign_off_steps, updated_at, updated_by)
         VALUES ($1, $2, $3::jsonb, $4::jsonb, now(), $5)
         ON CONFLICT (org_id) DO UPDATE SET
           monthly_sales_target = EXCLUDED.monthly_sales_target,
           product_terms = EXCLUDED.product_terms,
           sign_off_steps = EXCLUDED.sign_off_steps,
           updated_at = EXCLUDED.updated_at,
           updated_by = EXCLUDED.updated_by`,
        [
          tenant.orgId,
          target,
          JSON.stringify(changes.productTerms ?? current?.productTerms ?? []),
          JSON.stringify(changes.signOffSteps ?? current?.signOffSteps ?? []),
          tenant.userId,
        ],
      );
      const saved = await readRow(query, tenant.orgId);
      if (!saved) throw new Error("The playbook was written but could not be read back.");
      return saved;
    },
    "write",
  );
}
