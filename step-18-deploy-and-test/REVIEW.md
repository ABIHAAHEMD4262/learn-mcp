# Review rules for a release

Written on 2026-12-27. **Status: draft, waiting for Abiha's approval.**

Every release is reviewed against these rules before Abiha approves production.

## How to mark a finding

- **Blocking:** it could show data to the wrong company, lose data, leak a secret, break a tool, or make going back
  impossible. Or a required check is missing or red. Production waits until it is fixed and checked again.
- **Important:** it is wrong, but no customer is hurt today. Fix it now, or write down when.
- **Minor:** a matter of taste or a small text mistake.

Each finding names the file and line, what goes wrong and for whom. "Looks good" is not a finding.

## What to check

1. **The plan.** The release does what the approved `plan.md` says, and nothing else. Anything outside it is blocking
   until the plan is changed and approved.
2. **Companies stay apart.** The company comes only from the verified token. Every row, key and object name carries
   it. The cross-tenant tests and `npm run isolation` on staging are green. Staging and production share no data,
   setting, queue or secret.
3. **Permissions.** Each tool asks for the smallest permission it needs, and admin tools check the role on every call.
   Tools that destroy or publish something ask first.
4. **Secrets.** None is in the commit, the build, a log line or an answer.
5. **Architecture.** `scripts/check-architecture.sh` is green. A rule in `ARCHITECTURE.md` never changes together with
   the code it governs.
6. **Tools.** Names, descriptions, input limits and annotations are true. A changed description has new eval results.
7. **Evidence.** `VERIFICATION.md` names the commit being released. The oracle and the browser check ran on staging
   for that commit.
8. **Going back.** The version before this one works with the database as it is after this release.

After each fix, the checks it touches run again, and the evidence is updated.

## Reviews

