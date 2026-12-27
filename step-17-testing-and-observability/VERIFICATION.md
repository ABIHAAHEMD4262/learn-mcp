# Verification: step 17, 2026-12-27, commit 863ccde

Server: https://learn-mcp-step-17.abiha-mcp-3.workers.dev/mcp, deployed version `7ea10efb`. The code is
that of commit `863ccde`. The later commit with the tag `step-17-done` adds only documents, results and pictures.

| Level | What ran | Result | Evidence |
| --- | --- | --- | --- |
| 1. Source code | Typecheck and the architecture check, on every push | pass | [CI run 4](https://github.com/ABIHAAHEMD4262/learn-mcp/actions/runs/52103014517) |
| 2. Automated tests | 641 tests in 39 files, with the cross-tenant tests, against the Neon branch `step-17-dev` | pass | The same CI run, [TESTING.md](TESTING.md) |
| 2. Evals | 30 questions: does Claude choose the right tool first? And 5 questions really run | 28 of 30, and 5 of 5 | [results](evals/results/2026-12-27-11-23.md) |
| 2. By hand | 9 questions in Claude and 6 in ChatGPT, checked in the server's log | 15 of 15 | [evals/manual.md](evals/manual.md) |
| 3. Browser | Claude in Chrome on claude.ai: oracle cases 1, 4 and 7 and a sales report as Alice, case 3 and a search for Alice's order as Bob | 6 of 6: the widgets show the oracle's answers, no error in the page's console, and Bob can't see Alice's order | [pictures](verification/browser/) |
| 4. Business answers | 13 oracle cases as Alice and Bob: money to the cent, counts exact, names in the same order | 13 of 13 | [oracle.md](verification/oracle.md), [first run](verification/results/2026-12-27-11-43.md) |

Case 14 of the oracle must fail, and it does ([second run](verification/results/2026-12-27-11-47.md)). So the comparison notices a wrong number.

**Why Claude in Chrome:** I can control the Claude extension by approving each step, and it takes only the information that is needed, while the other options give extra detail. **Why these cases and this match rule:** all 13 cover every kind of question the step asks for, and money must be right to the cent.

## What failed, and what changed

- **Two GitHub test runs failed.** First the secrets had the wrong names, and then they pointed at two different databases. The CI file now checks both before any test runs.
- **The live logs had a false alarm.** Every good database call also logged "This socket has been closed". The server was only closing its own connection. Fixed, with a test. After the new deploy, 14 calls gave 0 problem lines.
- **Product search and policy search found nothing on the live server.** The search data had never been created there. A question asked by hand showed it, and no test did, because the tests use their own database. The data now exists for Alice's and Bob's companies.
- **ChatGPT answered one question from step 16.** Both apps were connected, and they have tools with the same names. Only the total showed it. Step 16 was disconnected, and the question was asked again.
- **Two evals miss (16 and 27).** Claude looks something up before it prepares a report or starts a draft. By hand, both ended with the right tool, so no description was changed.

## What this does not prove

- Claude wrote most of the SQL behind the oracle answers, and I ran it and read the answers. A mistake in how we both understand a question could still be there. Queries I write alone would be stronger proof.
- The data is a small sample: about 260 orders for each company. It says nothing about speed or cost with many customers.
- The evals ran with one Claude model on one day. Another model, or ChatGPT, can choose differently.
- The console check covers the claude.ai page. A widget runs in a frame of its own, so an error only inside that frame could be missed.
- Level 3 looks at a few widgets in Claude on one computer. Phones and other browsers were not checked.
