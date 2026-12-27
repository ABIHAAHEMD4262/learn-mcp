import { beforeAll, describe, expect, it } from "vitest";
import { type TestUser, addMember, call, createUser, tokenFor } from "./helpers";

// The admin tool checks the caller's role, read fresh from D1 on every request (step 04).
// Sales data isolation between companies is tested in sales.test.ts.
// Each test acts as a real signed-in user (a token our auth server signed), through /mcp, so
// these prove what Claude or ChatGPT would actually see, not just what the functions do.

// Alice and Bob each have their own company. Carol joins Alice's company as a plain member.
let alice: TestUser;
let bob: TestUser;
let carol: TestUser;
let aliceToken: string;
let bobToken: string;
let carolToken: string;

beforeAll(async () => {
  alice = await createUser("Alice Admin");
  bob = await createUser("Bob Other Company");
  const carolSignedUp = await createUser("Carol Member");
  await addMember(carolSignedUp.userId, alice.orgId, "member");
  carol = { userId: carolSignedUp.userId, orgId: alice.orgId }; // Carol connected to Alice's company
  [aliceToken, bobToken, carolToken] = await Promise.all([tokenFor(alice), tokenFor(bob), tokenFor(carol)]);
});

describe("list_company_members is admin only", () => {
  it("a member (Carol) gets a clear, recoverable 'admins only' error and no member data", async () => {
    const reply = await call(carolToken, "list_company_members");
    expect(reply.error).toBeUndefined();
    expect(reply.result?.isError).toBe(true);
    const text = reply.result?.content?.[0]?.text ?? "";
    expect(text).toMatch(/only company admins/i);
    expect(JSON.stringify(reply)).not.toContain("Alice Admin");
  });

  it("the admin (Alice) sees both people in her company, and no one from Bob's", async () => {
    const reply = await call(aliceToken, "list_company_members");
    expect(reply.result?.isError, JSON.stringify(reply)).toBeFalsy();
    const members = reply.result?.structuredContent?.members as { name: string; role: string }[];
    expect(members.map((m) => [m.name, m.role])).toEqual([
      ["Alice Admin", "admin"],
      ["Carol Member", "member"],
    ]);
    expect(reply.result?.structuredContent?.truncated).toBe(false);
  });

  it("Bob is admin of his own company, so he sees only himself", async () => {
    const reply = await call(bobToken, "list_company_members");
    const members = reply.result?.structuredContent?.members as { name: string }[];
    expect(members.map((m) => m.name)).toEqual(["Bob Other Company"]);
  });
});
