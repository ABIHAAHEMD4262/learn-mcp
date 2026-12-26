import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { canAdminister } from "../auth/scopes";
import { MembershipError, inviteMember, removeMember } from "../auth/membership";
import { askFirst, confirmationToken, orQuestion } from "../confirm";
import type { TenantContext } from "../tenant";
import { toolError, toolResult } from "./result";
import { refuseOverLimit } from "./write-limit";
import { safeError } from "../guard/log";

// invite_member and remove_member: admin only, always in the caller's own company (from the
// verified token). People are named by email, never by an internal user or company ID.

const Email = z.string().trim().email("Give the person's email address.").max(254).describe("The person's email address.");

const InviteMemberInput = z.object({
  email: Email,
  role: z.enum(["member", "admin"]).default("member").describe("The role they get when they accept: member (the default) or admin."),
  confirmationToken,
});

const InviteMemberOutput = z.object({
  email: z.string(),
  role: z.enum(["admin", "member"]),
  expiresAt: z.string().describe("When the invitation stops working, as an ISO 8601 timestamp."),
  acceptUrl: z.string().describe("The link the invitee opens to accept. The server sends no email: the admin sends this link themselves."),
});

const RemoveMemberInput = z.object({ email: Email, confirmationToken });

const RemoveMemberOutput = z.object({ email: z.string(), role: z.enum(["admin", "member"]) });

const ADMINS_ONLY = (what: string) =>
  `Forbidden: only company admins can ${what}, and you're a member of this company. Ask an admin of your company to do it.`;

function failure(error: unknown, tenant: TenantContext, what: string) {
  if (error instanceof MembershipError) return toolError(error.message);
  console.error(`membership error (org ${tenant.orgId}, request ${tenant.requestId}): ${safeError(error)}`);
  return toolError(`The member could not be ${what} just now. This is usually temporary: try again in a moment.`);
}

export function registerMemberTools(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "invite_member",
    {
      title: "Invite a member",
      description:
        "Invite someone to the signed-in user's company by email, as a member or an admin. Only company admins can use it. The server sends no email: it returns a link for the admin to send to the person, who signs in (or signs up) with that same email address and accepts. The invitation lasts 7 days, and a new invitation to the same person replaces the old one. The user is asked to confirm first.",
      scopeChallenge: canAdminister,
      inputSchema: InviteMemberInput,
      outputSchema: orQuestion(InviteMemberOutput),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ email, role, confirmationToken }, ctx) => {
      const refusal = await refuseOverLimit(tenant);
      if (refusal) return refusal;
      if (tenant.role !== "admin") return toolError(ADMINS_ONLY("invite members"));
      const question = await askFirst(ctx, tenant, confirmationToken, {
        tool: "invite_member",
        args: { email, role },
        message:
          role === "admin"
            ? `This invites ${email} to your company as an ADMIN. An admin sees all company data, and can invite and remove people.`
            : `This invites ${email} to your company as a member. A member sees the company's sales data and can create orders.`,
        word: email,
      });
      if (question) return question;
      try {
        const invitation = await inviteMember(tenant, email, role);
        const { invitationId: _id, ...shown } = invitation;
        return toolResult(
          `Invited ${shown.email} as ${shown.role}. Send them this link (it works until ${shown.expiresAt}): ${shown.acceptUrl}\nThey must sign in or sign up with ${shown.email} to accept.`,
          shown,
        );
      } catch (error) {
        return failure(error, tenant, "invited");
      }
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Remove a person, named by email, from the signed-in user's company. Only company admins can use it. The person loses access on their very next request. An admin can't remove themselves, and the company's only admin can't be removed. The user is asked to confirm first.",
      scopeChallenge: canAdminister,
      inputSchema: RemoveMemberInput,
      outputSchema: orQuestion(RemoveMemberOutput),
      // Removing someone takes away their access: destructive. Removing them twice changes nothing more.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ email, confirmationToken }, ctx) => {
      const refusal = await refuseOverLimit(tenant);
      if (refusal) return refusal;
      if (tenant.role !== "admin") return toolError(ADMINS_ONLY("remove members"));
      const question = await askFirst(ctx, tenant, confirmationToken, {
        tool: "remove_member",
        args: { email },
        message: `This removes ${email} from your company. They lose access at once, and only a new invitation can bring them back.`,
        word: email,
      });
      if (question) return question;
      try {
        const removed = await removeMember(tenant, email);
        return toolResult(`Removed ${removed.email} (${removed.role}) from your company. They lose access on their next request.`, removed);
      } catch (error) {
        return failure(error, tenant, "removed");
      }
    },
  );
}
