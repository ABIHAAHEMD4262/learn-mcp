import { type McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { skillEntry, SkillsExtension, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import monthlySalesReview from "../../skills/monthly-sales-review/SKILL.md?raw";
import salesEventFollowUp from "../../skills/sales-event-follow-up/SKILL.md?raw";
import { getPlaybook } from "../company/playbook";
import type { TenantContext } from "../tenant";
import { checkReadLimit } from "../tools/write-limit";
import { PLAYBOOK_SKILL, renderPlaybook } from "./playbook";
import { safeError } from "../guard/log";

// Step 10: the skills this server offers, through the Skills over MCP extension.
//
// The SDK's extension does the protocol: it declares the capability, answers skills/list, skills/get
// and resources/read, checks each entry, and works out each file's digest (a hash of its contents).
// We decide two things:
// - which skills a caller may see: the shared ones, plus their own company's playbook. The company
//   comes from the tenant context, never from a URI: every company's playbook has the same URI, so
//   there is no address to guess for another company's;
// - the cache scope: "private", so a shared cache never hands one company's answer to another.
//
// The extension has no version field. A client notices a change by the digest, which changes
// whenever the text does: for the playbook, as soon as an admin changes the settings behind it.

type LoadedSkill = { name: string; uri: string; text: string };

const uriOf = (name: string) => `skill://${name}/SKILL.md`;

// The same for every company, so these must never hold a company's data. Git on Windows may check the
// file out with CRLF line endings; normalising them gives the same digest on every computer.
const SHARED: LoadedSkill[] = [
  { name: "monthly-sales-review", text: monthlySalesReview },
  // Step 15: what to do when an event arrives. The steps are here, never in the event itself: an event
  // carries text that people typed, so a model must not take instructions from it.
  { name: "sales-event-follow-up", text: salesEventFollowUp },
].map(({ name, text }) => ({ name, text: text.replaceAll("\r\n", "\n"), uri: uriOf(name) }));

// The caller's company's playbook, read fresh from Neon, or undefined if it hasn't written one.
async function loadPlaybook(tenant: TenantContext): Promise<LoadedSkill | undefined> {
  await checkReadLimit(tenant);
  try {
    const playbook = await getPlaybook(tenant);
    return playbook ? { name: PLAYBOOK_SKILL, uri: uriOf(PLAYBOOK_SKILL), text: renderPlaybook(playbook) } : undefined;
  } catch (error) {
    // The name of the problem goes to the logs; the caller gets a message without internal details.
    console.error(`playbook error: ${safeError(error)}`);
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      "Your company's playbook could not be read. This is usually temporary: wait a moment and try again.",
    );
  }
}

// One skill by its URI. A shared skill never needs the database.
async function find(tenant: TenantContext, uri: string): Promise<LoadedSkill | undefined> {
  const shared = SHARED.find((skill) => skill.uri === uri);
  if (shared) return shared;
  return uri === uriOf(PLAYBOOK_SKILL) ? loadPlaybook(tenant) : undefined;
}

const entryOf = (skill: LoadedSkill) => skillEntry(skill.name, { "SKILL.md": skill.text });

function skillsFor(tenant: TenantContext): SkillSource {
  return {
    async list() {
      const playbook = await loadPlaybook(tenant);
      return { skills: await Promise.all([...SHARED, ...(playbook ? [playbook] : [])].map(entryOf)) };
    },
    async get(uri) {
      const skill = await find(tenant, uri);
      return skill && entryOf(skill);
    },
    async read(uri) {
      const skill = await find(tenant, uri);
      return skill && { text: skill.text, mimeType: "text/markdown" };
    },
    // No listResources: skills are found through skills/list. Adding them to resources/list too would
    // make that call, which also lists the widgets, depend on the sales database.
  };
}

// Must run before the server connects. createServer runs once per request, so each request gets an
// extension of its own, tied to that caller's company.
export function registerSkills(server: McpServer, tenant: TenantContext): void {
  new SkillsExtension({ source: skillsFor(tenant), cacheHint: { ttlMs: 0, cacheScope: "private" } }).attach(server);
}
