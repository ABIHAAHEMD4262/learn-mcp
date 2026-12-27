import { env } from "cloudflare:workers";
import type { TenantContext } from "../tenant";
import { auth } from "./auth";
import { type Role, adminCount, memberByEmail } from "./companies";

// Inviting and removing company members, for the admin-only MCP tools.
//
// Better Auth's organization endpoints (/organization/invite-member, /remove-member) expect a
// signed-in BROWSER session, not the OAuth access token Claude or ChatGPT sends to /mcp. So these
// functions write through Better Auth's own database adapter instead, the same tables and the same
// shapes the endpoints use, inside the tenant context: the company is always the caller's company
// from the verified token, never something from tool input. The caller (the tool) checks that the
// user is an admin; these functions check the rules about the target.
//
// The invitee accepts on this server's own signed-in page, /accept-invitation (src/auth/pages.ts),
// through Better Auth's /organization/accept-invitation endpoint, which checks that the signed-in
// user's email matches the invitation (see TENANCY.md for what that does and doesn't prove).

// How long an invitation stays open.
const INVITATION_DAYS = 7;

// A refusal the tool can show as is: what went wrong and what to do instead.
export class MembershipError extends Error {}

export type Invitation = { invitationId: string; email: string; role: Role; expiresAt: string; acceptUrl: string };

export async function inviteMember(tenant: TenantContext, email: string, role: Role): Promise<Invitation> {
  const address = email.trim().toLowerCase();
  if (await memberByEmail(tenant.orgId, address)) {
    throw new MembershipError(`${address} is already a member of your company, so there is nothing to invite.`);
  }
  const adapter = (await auth.$context).adapter;

  // One open invitation per person per company: a new invite replaces an older pending one, so a
  // changed role or a lost link never leaves two live links behind.
  await adapter.updateMany({
    model: "invitation",
    where: [
      { field: "organizationId", value: tenant.orgId },
      { field: "email", value: address },
      { field: "status", value: "pending" },
    ],
    update: { status: "canceled" },
  });

  const expiresAt = new Date(Date.now() + INVITATION_DAYS * 24 * 60 * 60 * 1000);
  const invitation = await adapter.create<Record<string, unknown>, { id: string }>({
    model: "invitation",
    data: {
      organizationId: tenant.orgId,
      email: address,
      role,
      status: "pending",
      expiresAt,
      createdAt: new Date(),
      inviterId: tenant.userId,
    },
  });
  return {
    invitationId: invitation.id,
    email: address,
    role,
    expiresAt: expiresAt.toISOString(),
    acceptUrl: `${env.BETTER_AUTH_URL}/accept-invitation?id=${encodeURIComponent(invitation.id)}`,
  };
}

export async function removeMember(tenant: TenantContext, email: string): Promise<{ email: string; role: Role }> {
  const address = email.trim().toLowerCase();
  const target = await memberByEmail(tenant.orgId, address);
  if (!target) throw new MembershipError(`No one with the email ${address} is a member of your company.`);
  if (target.userId === tenant.userId) {
    throw new MembershipError("You can't remove yourself. Ask another admin of your company to remove you.");
  }
  if (target.role === "admin" && (await adminCount(tenant.orgId)) <= 1) {
    throw new MembershipError("That person is the company's only admin, so removing them would leave no one able to manage it.");
  }
  const adapter = (await auth.$context).adapter;
  await adapter.delete({ model: "member", where: [{ field: "id", value: target.memberId }] });
  // Nothing else to revoke: every request re-checks membership in D1 (src/tenant/resolve.ts), so
  // their still-valid token gets a 403 on its very next call.
  return { email: address, role: target.role };
}
