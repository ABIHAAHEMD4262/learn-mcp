import { describe, expect, it } from "vitest";
import { EVENT_NAMES, EventArguments, EventOccurrence, describeEvents } from "../src/events/definitions";

// Step 15, prompt 3: what the two events look like. No database needed.

const order = {
  eventId: "7d5f1c1e-6a53-4c0b-9d3e-0c8a2a4c1b11",
  name: "order.created",
  timestamp: "2026-12-24T10:00:00.000Z",
  data: { orderNumber: "SO-00261", customer: "Blue Bottle Books", total: 129.5, currency: "USD" },
};
const target = {
  ...order,
  name: "sales.threshold_reached",
  data: { month: "2026-12", total: 10_250, threshold: 10_000, currency: "USD" },
};

describe("event definitions", () => {
  it("has exactly the two events, each with a description and both schemas", () => {
    expect(EVENT_NAMES).toEqual(["order.created", "sales.threshold_reached"]);
    for (const event of describeEvents()) {
      expect(event.description.length).toBeGreaterThan(20);
      expect(event.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
      expect(event.payloadSchema).toMatchObject({ type: "object", additionalProperties: false });
    }
  });

  it("accepts a good event of each kind", () => {
    expect(EventOccurrence.safeParse(order).success).toBe(true);
    expect(EventOccurrence.safeParse(target).success).toBe(true);
  });

  it("refuses data that belongs to the other event, a bad month, and an ID that isn't one", () => {
    expect(EventOccurrence.safeParse({ ...order, data: target.data }).success).toBe(false);
    expect(EventOccurrence.safeParse({ ...target, data: { ...target.data, month: "2026-13" } }).success).toBe(false);
    expect(EventOccurrence.safeParse({ ...order, eventId: "1" }).success).toBe(false);
  });

  it("refuses extra details, so an email or a company ID can't slip into an event", () => {
    for (const extra of [{ email: "someone@example.com" }, { orgId: "org_1" }, { lines: [] }]) {
      expect(EventOccurrence.safeParse({ ...order, data: { ...order.data, ...extra } }).success).toBe(false);
    }
  });

  it("lets nobody choose a company when subscribing", () => {
    expect(EventArguments.safeParse({}).success).toBe(true);
    expect(EventArguments.safeParse({ orgId: "org_1" }).success).toBe(false);
  });
});
