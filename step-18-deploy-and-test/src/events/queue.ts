import { env } from "cloudflare:workers";
import { z } from "zod";
import { type TenantContext, type TenantEnvelope, tenantEnvelope } from "../tenant";
import type { PlannedDelivery } from "../state/company-events";
import { ids, logProblem } from "../guard/log";
import { span } from "../guard/trace";

// The events queue (step 15). This is the only file that sends to it (test/architecture.test.ts checks).
//
// Two kinds of message, both in the tenant envelope (step 7):
// - "publish": this company may have new events. Read the outbox and work out who gets what.
// - "deliver": send one event to one subscriber. One message each, so a slow app delays nobody else.
// Neither carries the event itself. It is read from the outbox when it is sent, as that company.

const Envelope = z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string().min(1) });

export const EventMessage = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("publish"), tenant: Envelope }),
  // Here the envelope's user is the subscriber, whose membership is checked again before sending.
  z.object({ kind: z.literal("deliver"), tenant: Envelope, subscriptionId: z.string().min(1), messageId: z.string().min(1) }),
]);

export type EventMessage = z.infer<typeof EventMessage>;
export type DeliverMessage = Extract<EventMessage, { kind: "deliver" }>;

// Longer than a COMMIT takes: the database stops any statement after 5 seconds.
const AFTER_COMMIT_SECONDS = 6;

// Called INSIDE the order's transaction, just before COMMIT, with a delay longer than the commit takes.
//
// Sending after the commit has a gap: if the server stops between the two, the order is saved and
// nobody is told. Sending before it has no gap. If the order is rolled back after all, the message
// finds nothing new in the outbox and does nothing.
//
// If the queue can't be reached, the order is still saved. Its event waits in the outbox and goes out
// with the company's next event, or when an app renews its subscription.
export async function publishAfterCommit(cause: TenantEnvelope): Promise<void> {
  await publish({ orgId: cause.orgId, userId: cause.userId, requestId: cause.requestId }, AFTER_COMMIT_SECONDS);
}

// For events that are already saved: a new or renewed subscription may have some waiting.
export const publishNow = (tenant: TenantContext) => publish(tenantEnvelope(tenant), 0);

async function publish(tenant: TenantEnvelope, delaySeconds: number): Promise<void> {
  const message: EventMessage = { kind: "publish", tenant };
  try {
    await span("queue send: event publish", { orgId: tenant.orgId, requestId: tenant.requestId }, () => env.EVENTS_QUEUE.send(message, { delaySeconds }));
  } catch (error) {
    logProblem("event publish message not sent", error, ids(tenant));
  }
}

// At most 100 messages fit in one call.
export const MAX_BATCH = 100;

export async function queueDeliveries(cause: TenantEnvelope, deliveries: PlannedDelivery[]): Promise<void> {
  await env.EVENTS_QUEUE.sendBatch(
    deliveries.map(({ messageId, subscriptionId, userId }) => ({
      body: { kind: "deliver", tenant: { orgId: cause.orgId, userId, requestId: cause.requestId }, subscriptionId, messageId } satisfies EventMessage,
    })),
  );
}
