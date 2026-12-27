# Release checklist

Use it from top to bottom for every production release. A box that can't be ticked stops the release.

## 1. Before

- [ ] The change is in the approved `plan.md`, or the plan was changed and approved again.
- [ ] `CHANGELOG.md` has the new version, with what changed for a customer.
- [ ] If the database changed, the section "Database changes" below was followed.
- [ ] The commit is on `main`, and I know its short number, such as `2a5a434`.

## 2. Staging

Start the release: GitHub, **Actions**, **Step 18 pipeline**, **Run workflow**, branch `main`, and the version.

- [ ] The pipeline is green up to the approval: tests, both builds, staging, isolation, oracle and evals.
- [ ] The browser check was done on staging (Alice's charts and orders, and Bob can't see Alice's order).
- [ ] `VERIFICATION.md` is updated and names **this** commit.
- [ ] The release was reviewed with `REVIEW.md`. No blocking finding is open.

## 3. Approve

- [ ] On the run's page, the commit is the one I reviewed.
- [ ] **Review deployments**, `step-18-production`, **Approve and deploy**.

The pipeline then gives the new version 10% of the calls, checks it for a minute, and gives it 100%. If a check
fails, it puts everybody back on the version before it.

## 4. After

- [ ] One reading question in Claude, on production, gives a right answer.
- [ ] The messages of `CLIENT-TESTS.md` for the tools and widgets that changed pass in Claude and in ChatGPT.
- [ ] The logs and traces are watched for 15 minutes, then once more the next day (below).

| Watch | Where | Worry when |
| --- | --- | --- |
| Problem lines | Worker `learn-mcp-step-18`, **Observability**, filter `problem = true` | There is any line that wasn't there before the release |
| Errors for each version | The Worker's **Deployments** and **Metrics** | The new version has more errors than the old one |
| Refused calls | Lines with the result `forbidden` | They rise at once: a permission may be wrong |
| Slow tools | Traces, sorted by duration | A tool needs twice as long as before |
| Tools that go quiet | Count of calls for each tool | A tool's calls drop, but people ask the same: its description may be the reason |
| Stuck work | The two `-dlq` queues | Any message in them |

`OBSERVABILITY.md` explains the lines and has the commands.

## Going back

Go back at once when customers get wrong answers, can't sign in, or see an error they didn't see before. Look for
the reason afterwards.

```powershell
npm run rollback -- --target=production
```

It puts the version before this one back for everybody. To choose another version, add `--to=` and its ID from the
Worker's **Deployments** page. Then ask one reading question, and write in `CHANGELOG.md` what happened.

A rollback changes only the code. It does **not** undo changes in the database, the queues, the settings or the
secrets. It can't cross a release that added or removed a Durable Object class. Then a new release repairs it.

## Database changes

The version before this one must still work after the change, or going back is impossible. So a change takes two releases:

1. **Add** the new column or table. The old code doesn't notice it. Migrate dev, staging and then production, each
   just before its deploy: `npm run db:migrate -- --target=staging`, later `--target=production`.
2. **Remove** the old one in a later release, when nobody needs to go back to the version that reads it.
