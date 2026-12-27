import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { getCompanyEvents, getUserState } from "../state";
import { LIFETIME } from "../state/company-events";
import type { TenantContext } from "../tenant";
import { problemWithUrl, secretBytes, verifyCallback } from "./callback";
import type { EventName } from "./definitions";
import { publishNow } from "./queue";
import { startingPoint } from "./read";

// Webhook subscriptions (step 15). The app gives us an address and a secret; we call that address when
// something happens. The person and the company always come from the token, never from the request.

const RESOURCE_EXHAUSTED = -32025;
const CALLBACK_ENDPOINT_ERROR = -32027;

const invalid = (message: string) => new ProtocolError(ProtocolErrorCode.InvalidParams, message);

// The same person, address and event always give the same ID, so subscribing again renews. The event
// arguments aren't in it, because these events take none. Knowing an ID gives no rights.
async function subscriptionId(tenant: TenantContext, url: string, name: EventName): Promise<string> {
  const key = new TextEncoder().encode(JSON.stringify([tenant.orgId, tenant.userId, url, name]));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", key));
  return `sub_${[...hash.slice(0, 16)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export type SubscribeRequest = {
  name: EventName;
  url: string;
  secret: string;
  after: number | null;
  maxAgeMs?: number | undefined;
  ttlMs?: number | null | undefined;
};

export async function subscribe(tenant: TenantContext, request: SubscribeRequest) {
  const { name, url, secret } = request;
  const problem = problemWithUrl(url);
  if (problem) throw invalid(problem);
  if (!secretBytes(secret)) throw invalid('The secret must be "whsec_" followed by 24 to 64 random bytes in base64.');

  // Subscribing makes this server call an outside address, so it counts towards the write limit.
  const allowed = await getUserState(tenant).countWrite();
  if (!allowed.allowed) {
    throw new ProtocolError(RESOURCE_EXHAUSTED, `ResourceExhausted: too many changes. Try again in ${allowed.retryAfterSeconds} seconds.`, { limit: "writes", retryAfterMs: allowed.retryAfterSeconds * 1000 });
  }
  const tooMany = (max: number) =>
    new ProtocolError(RESOURCE_EXHAUSTED, `ResourceExhausted: at most ${max} subscriptions. End one with events/unsubscribe first.`, { limit: "subscriptions", max });

  const id = await subscriptionId(tenant, url, name);
  const company = getCompanyEvents(tenant);
  const check = await company.check(id, tenant.userId, url);
  if (check.tooMany !== null) throw tooMany(check.tooMany);

  // Read before the address is asked, so an event saved in the meantime is not missed.
  const start = await startingPoint(tenant, name, request.after, request.maxAgeMs);
  if (!check.verified) {
    const reason = await verifyCallback({ subscriptionId: id, url, secrets: [secret] });
    if (reason) throw new ProtocolError(CALLBACK_ENDPOINT_ERROR, "CallbackEndpointError: the callback address did not confirm that it wants these events.", { reason });
    await company.markVerified(tenant.userId, url);
  }

  const saved = await company.subscribe({ id, userId: tenant.userId, name, url, secret, lifetimeMs: request.ttlMs ?? LIFETIME.max, startAfter: start.position });
  if (!saved.ok) {
    if (saved.problem === "too_many") throw tooMany(saved.max);
    throw new ProtocolError(ProtocolErrorCode.InternalError, "The subscription could not be saved. Try again.");
  }
  await publishNow(tenant); // events from its starting point on, if there are any
  return {
    id,
    refreshBefore: saved.expiresAt,
    cursor: String(saved.position),
    // A live subscription just carries on, so nothing was skipped.
    truncated: saved.created && start.truncated,
    ...(saved.status && { deliveryStatus: saved.status }),
  };
}

export async function unsubscribe(tenant: TenantContext, name: EventName, url: string): Promise<boolean> {
  return getCompanyEvents(tenant).unsubscribe(await subscriptionId(tenant, url, name), tenant.userId);
}
