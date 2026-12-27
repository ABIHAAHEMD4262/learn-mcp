# Production plan: step 18

Written on 2026-12-27. **Status: approved by Abiha on 2026-12-27.**

## 1. Three environments

Each one has its own data, names and secrets. Nothing is shared between them.

| | dev | staging | production |
| --- | --- | --- | --- |
| Who uses it | Abiha and the tests | Test users Alice and Bob | Customers |
| Where it runs | This computer and GitHub's tests | Cloudflare | Cloudflare |
| Worker | none, only local | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| Address | `localhost:8787` | `learn-mcp-step-18-staging.abiha-mcp-3.workers.dev` | `learn-mcp-step-18.abiha-mcp-3.workers.dev` |
| Neon branch | `step-18-dev` | `step-18-staging` | `step-18` |
| Sign-in database (D1) | local copy | `learn-mcp-step-18-staging-auth` | `learn-mcp-step-18-auth` |
| Settings (KV) | local copy | `learn-mcp-step-18-staging-config` | `learn-mcp-step-18-config` |
| Hyperdrive | none | 2 | 2 |
| Queues | local copies | 4 with `staging` in the name | 4 |
| Durable Objects and Workflow | local copies | belong to the staging Worker | belong to the production Worker |

`cloudflare.config.ts` chooses with a switch on the mode: `development` and `test` give dev, `staging` gives
staging, `production` gives production. Any other word stops with an error.

**Room on the free plans:** the third Cloudflare account has 4 of 10 Hyperdrive configs. This step adds 4.
Neon's project `learn-mcp-3` is nearly full, so this step uses a new free project, `learn-mcp-4`.

## 2. The address

A custom domain costs money every year, and we don't own one. So production starts on its `workers.dev`
address. The config has one place for a domain: when it is filled in, `cf deploy` attaches it (`domains`).
Moving later means that everybody signs in again, because a token is made for one address.

## 3. Secrets

| Secret | Where it lives | Who puts it there |
| --- | --- | --- |
| `BETTER_AUTH_SECRET`, `CONFIRMATION_KEY` | Each Worker, with different values for staging and production | The first-deploy script makes them. They are never shown |
| Database passwords | Hyperdrive, one set for each environment | The password script makes them. They are never shown |
| Neon owner strings, three | `.dev.vars` on this computer | Abiha |
| The two Neon strings of `step-18-dev` | GitHub secrets | Abiha |
| Cloudflare token for deploys | GitHub secret | Abiha |
| Anthropic API key, passwords of Alice and Bob on staging | GitHub secrets | Abiha |

Git ignores `.dev.vars`. The deployed Workers hold no connection string.

## 4. The pipeline on GitHub

1. **Every push** that changes this step: architecture check, typecheck and all tests.
2. **On `main`, when 1 passes:** build once for each environment, deploy the staging build, and check staging:
   sign in as Alice and Bob, try to reach the other company's data, and compare the oracle's answers.
3. **A release, started by hand** with the "Run workflow" button: 1 and 2, then the 30 evals against staging.
   Fewer passes than the last release stops it. The evals cost about 0.30 dollars, so ordinary pushes don't run them.
4. **Abiha approves** on GitHub. Only then does the production build from the same run go live: first to 10% of the
   calls, then a check, then 100%.

The two builds come from the same commit and hold the same code. Only the settings differ. The pipeline compares them.

## 5. Going back

- `npm run rollback` puts the earlier version back in one command. It changes the code, not the data.
- So a database change must also work with the version before it. This release has no database change.
- We practise one rollback on production before the step is finished.

## 6. The order of work

1. Make the resources, run the database migrations, and deploy staging. Test it.
2. Deploy production for the first time. A Worker must exist before it can hold secrets, so this one deploy is by hand.
3. Turn on the pipeline, and make one real release through it.
4. Test every tool and widget in claude.ai, Claude Desktop and ChatGPT.
5. Update `VERIFICATION.md`, review the release with `REVIEW.md`, and practise the rollback.
