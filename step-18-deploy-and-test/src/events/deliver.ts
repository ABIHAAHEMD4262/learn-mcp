import { getCompanyEvents } from "../state";
import { asService, recheckTenant, type TenantEnvelope } from "../tenant";
import { post } from "./callback";
import { type DeliverMessage, EventMessage, MAX_BATCH, queueDeliveries } from "./queue";
import { readEvent, readNewEvents } from "./read";
import { audit, ids, logProblem } from "../guard/log";
import { span } from "../guard/trace";

// The events queue's consumer (step 15): finds the subscribers of new events, and calls their apps.
// No tool call waits for any of this.

const DEAD_LETTERS = /-dlq$/;
const FORBIDDEN = -32024;

// The wait before each new try, in seconds. 5 tries in about 10 minutes (maxRetries in cloudflare.config.ts).
const WAITS = [15, 60, 180, 360];
// Events read from the outbox at a time.
const PAGE = 50;

export async function consumeEvents(batch: MessageBatch): Promise<void> {
  const gaveUp = DEAD_LETTERS.test(batch.queue);
  // Side by side, so one slow app doesn't hold up the others in its batch.
  await Promise.all(
    batch.messages.map(async (message) => {
      const parsed = EventMessage.safeParse(message.body);
      if (!parsed.success) {
        logProblem("event message dropped", new Error("It does not have the expected shape."));
        return message.ack();
      }
      const { tenant, kind } = parsed.data;
      const began = Date.now();
      try {
        const done = await span(`queue message: event ${kind}`, { orgId: tenant.orgId, requestId: tenant.requestId, attempt: message.attempts }, () =>
          gaveUp ? giveUp(parsed.data) : kind === "publish" ? publish(tenant) : deliver(parsed.data),
        );
        audit(tenant, `queue/event-${kind}`, done ? "ok" : "failed", { durationMs: Date.now() - began, attempt: message.attempts, ...(!done && { errorType: "not_delivered" }) });
        if (done) return message.ack();
      } catch (error) {
        // Only the kind of problem: a database error's text can hold data, or a connection string.
        logProblem(`event ${kind}`, error, { ...ids(tenant), attempt: message.attempts });
      }
      message.retry({ delaySeconds: WAITS[Math.min(message.attempts, WAITS.length) - 1] ?? 15 });
    }),
  );
}

// Reads the company's new events and puts one message on the queue for each subscriber.
async function publish(cause: TenantEnvelope): Promise<true> {
  const company = getCompanyEvents(cause);
  for (;;) {
    const from = await company.readFrom();
    if (from === null) return true; // nobody is subscribed
    const { events, upTo, hasMore } = await readNewEvents(await asService("service:events", cause), from, PAGE);
    const planned = await company.plan(events, upTo);
    // Marked only after the queue has them. If this stops halfway, the next publish sends the rest. A
    // message that goes out twice is noticed in deliver().
    for (let i = 0; i < planned.length; i += MAX_BATCH) {
      const part = planned.slice(i, i + MAX_BATCH);
      await queueDeliveries(cause, part);
      await company.markQueued(part.map((d) => d.messageId));
    }
    if (!hasMore) return true;
  }
}

// Sends one event to one subscriber. Returns false when it should be tried again.
async function deliver({ tenant: envelope, subscriptionId, messageId }: DeliverMessage): Promise<boolean> {
  const company = getCompanyEvents(envelope);
  const delivery = await company.openDelivery(messageId, envelope.userId);
  if (!delivery) return true; // it has arrived already, or the subscription has ended
  const to = { subscriptionId, url: delivery.url, secrets: delivery.secrets };

  // Is the subscriber still a member of this company NOW? They may have left since they subscribed.
  const tenant = await recheckTenant(envelope);
  if (!tenant) {
    await company.removeUser(envelope.userId);
    // Tell the app once that it is over. It gets no company data, and if this fails, nothing is lost.
    await post(to, `msg_terminated_${crypto.randomUUID()}`, { type: "terminated", error: { code: FORBIDDEN, message: "Forbidden", data: { reason: "Access revoked" } } });
    return true;
  }

  // Row-level security shows only this company's events, whatever number the message leads to.
  const event = await readEvent(tenant, delivery.eventNo);
  if (!event || event.name !== delivery.name) {
    await company.giveUp(messageId); // nothing to send
    return true;
  }
  const result = await post(to, messageId, { ...event, cursor: String(delivery.position) });
  // 410 and 413 mean "don't send this one again".
  const done = result.ok || result.status === 410 || result.status === 413;
  await company.recordTry(messageId, result.ok ? null : result.reason, done);
  return done;
}

// The dead-letter queue: every try failed. The app can still ask for the event itself, from the last
// position it remembers. A "publish" that failed needs nothing: its events wait in the outbox.
async function giveUp(message: EventMessage): Promise<true> {
  logProblem(`event ${message.kind}`, new Error("Given up after every try."), ids(message.tenant));
  if (message.kind === "deliver") await getCompanyEvents(message.tenant).giveUp(message.messageId);
  return true;
}
