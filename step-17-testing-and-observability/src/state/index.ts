import { env } from "cloudflare:workers";
import { type TenantContext, type TenantEnvelope, tenantObjectName } from "../tenant";
import type { CompanyEvents } from "./company-events";
import type { UserState } from "./user-state";

// The ONE way to reach a user's Durable Object. test/architecture.test.ts checks that nothing else
// in src/ touches the USER_STATE binding.
//
// The name is "org:<orgId>:user:<userId>", built by the tenant module from the tenant context:
// the company and user in the verified token, with the membership re-checked on this request.
// It must never come from tool input. A name is all it takes to open an object, so if the model
// could pass a user ID, a wrong guess or a planted instruction would open someone else's draft.
// The company is in the name as well as the user, because one person can belong to two companies
// and must have a separate draft in each.
export function getUserState(tenant: TenantContext): DurableObjectStub<UserState> {
  // cf types a binding that names its Worker by a string without the class, so we say which class it
  // is. cloudflare.config.ts (exportName: "UserState") is what makes that true.
  return env.USER_STATE.getByName(tenantObjectName(tenant)) as unknown as DurableObjectStub<UserState>;
}

// The company's own object, "org:<orgId>": who is subscribed to its events (step 15). The company comes
// from the tenant context, or from the envelope of a queue message, which was filled from one.
export function getCompanyEvents(tenant: TenantEnvelope): DurableObjectStub<CompanyEvents> {
  return env.COMPANY_EVENTS.getByName(tenantObjectName(tenant, "company")) as unknown as DurableObjectStub<CompanyEvents>;
}
