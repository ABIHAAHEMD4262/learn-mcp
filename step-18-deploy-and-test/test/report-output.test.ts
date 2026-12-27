import { describe, expect, it } from "vitest";
import { wholeYear } from "../src/reports/period";
import type { ReportStatus } from "../src/reports/status";
import { Output, reportResult } from "../src/tools/get-report-status";

// Step 18: found by scripts/isolation.ts on staging. The answer held a field (currency) that the tool's output
// schema didn't list, and a client that checks answers against the schema refused every report.

const built: ReportStatus = {
  runId: "3f2b8c1e-5d4a-4c6b-9e7f-1a2b3c4d5e6f",
  year: 2026,
  period: wholeYear(2026),
  status: "published",
  currentStep: "Done",
  statusReason: null,
  startedAt: "2026-12-27T00:00:00.000Z",
  updatedAt: "2026-12-27T00:00:00.000Z",
  stalled: false,
  manages: true,
  mine: true,
  ordersFound: 1,
  currency: "USD",
  report: {
    year: 2026, orders: 1, revenue: 9.99, averageOrderValue: 9.99,
    months: [{ month: "2026-01", orders: 1, revenue: 9.99 }],
    topProducts: [{ product: "Lantern", units: 1, revenue: 9.99 }],
    otherProducts: { count: 0, revenue: 0 },
    topCustomers: [{ customer: "Acme", city: "Paris", orders: 1, revenue: 9.99 }],
    otherCustomers: { count: 0, revenue: 0 },
  },
};

describe("a report's answer matches the output schema", () => {
  it.each([["built", built], ["still running", { ...built, status: "running" as const, report: null }]])("%s", (_, status) => {
    const { structuredContent } = reportResult(status);
    // parse drops every field the schema doesn't list, so a field that isn't listed makes these two differ.
    expect(Output.parse(structuredContent)).toEqual(structuredContent);
  });
});
