// The days a report covers: the first and the last, both included, as "YYYY-MM-DD".
export type Period = { from: string; to: string };

export const wholeYear = (year: number): Period => ({ from: `${year}-01-01`, to: `${year}-12-31` });

// "2025-03" to "2025-08" becomes 2025-03-01 to 2025-08-31.
export function monthsToPeriod(first: string, last: string): Period {
  const [year, month] = last.split("-").map(Number) as [number, number];
  // Day 0 of the next month is the last day of this one. JavaScript counts months from 0.
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { from: `${first}-01`, to: `${last}-${days}` };
}

// How many calendar months the period touches: March to March of the next year is 13.
export function countMonths({ from, to }: Period): number {
  const index = (day: string) => Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7));
  return index(to) - index(from) + 1;
}

// What people call the report: "The 2025 sales report", or "The sales report for 2025-03 to 2025-08".
export function reportName({ from, to }: Period): string {
  const year = from.slice(0, 4);
  if (from === `${year}-01-01` && to === `${year}-12-31`) return `The ${year} sales report`;
  const [first, last] = [from.slice(0, 7), to.slice(0, 7)];
  return `The sales report for ${first === last ? first : `${first} to ${last}`}`;
}
