import { z } from "zod";

// The optional date range shared by the sales tools. Both ends are inclusive calendar days.
// Left out, a question covers every order the company has.

const isoDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, { error: "Use a date in YYYY-MM-DD form, for example 2026-03-31." })
  .refine((value) => !Number.isNaN(Date.parse(`${value}T00:00:00Z`)), { error: "Not a real calendar date." });

export const PeriodInput = {
  from: isoDay.optional().describe("First day to include, as YYYY-MM-DD. Leave it out to start from the first order."),
  to: isoDay.optional().describe("Last day to include, as YYYY-MM-DD. Leave it out to run up to the latest order."),
};

export const PeriodOutput = z.object({
  from: z.string().nullable().describe("First day included, or null for no lower bound."),
  to: z.string().nullable().describe("Last day included, or null for no upper bound."),
});

// Returns an error message when the range is backwards, otherwise null.
export function checkPeriod(from: string | undefined, to: string | undefined): string | null {
  if (from && to && from > to) return `The range is backwards: from (${from}) is after to (${to}). Swap them and try again.`;
  return null;
}

export function describePeriod(from: string | undefined, to: string | undefined): string {
  if (from && to) return `from ${from} to ${to}`;
  if (from) return `from ${from} onwards`;
  if (to) return `up to ${to}`;
  return "across all orders";
}
