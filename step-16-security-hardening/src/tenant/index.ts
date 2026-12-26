// The tenant module: the one place that knows who is calling and for which company.
// See TENANCY.md for the isolation decision behind it.
export type { Role, TenantContext, Tier } from "./context";
export { type ServiceContext, asService, checkService } from "./service";
export { companyOf, recheckTenant, resolveTenant, tenantFromAuthInfo } from "./resolve";
export { type TenantEnvelope, tenantEnvelope, tenantKey, tenantObjectName } from "./names";
