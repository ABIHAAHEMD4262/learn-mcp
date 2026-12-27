import { betterAuth } from "better-auth";
import { env } from "cloudflare:workers";
import { companyIdsFor } from "./companies";
import { buildAuthOptions } from "./options";

// The one Better Auth instance, created once when the Worker starts. It keeps no request data
// in memory: users, sessions, clients and keys all live in D1 (env.AUTH_DB).
export const auth = betterAuth(
  buildAuthOptions({
    database: env.AUTH_DB,
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    companyIdsFor,
  }),
);
