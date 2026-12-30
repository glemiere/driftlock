# Evaluating the audit loop

## Reproduce the safety checks locally

Use Node.js 22 or newer and Git. From a development checkout, run `npm ci` and then run the focused suite.

```sh
npm test -- --runTestsByPath \
  tests/audit-invariants.test.ts tests/review-apply.test.ts \
  tests/turns.test.ts tests/codex-limits.test.ts tests/model-check.test.ts \
  tests/prompt-policy.test.ts tests/leads.test.ts tests/session-memory.test.ts \
  tests/maintenance-outcomes.test.ts tests/backlog.test.ts \
  tests/architecture.test.ts tests/scan-signals.test.ts tests/scan.test.ts
```

The fixtures script the Codex stream and quota readings. They exercise real temporary repositories, quality commands and hooks. No remote repository, GitHub login or paid turns are required.

| Case | Expected outcome |
| --- | --- |
| Passing check or hook changes a reviewed file | No verified commit or push. Preserve unexpected checkout state for inspection. |
| Later step fails, undoes prior work or needs a new path | Stop the plan. Roll back attributable changes only. |
| Existing implementation already satisfies a step | Require zero edits, evidence and an independent check. |
| Reviewer unavailable, interrupted stream or missing usage under a token cap | Never request a repair solely because a review failed to run. Prevent publication on failure. |
| Too few calls left | Defer before writing. Count retries against the same limit. |
| Repeated finding alongside fresh work | Ask once for the independent work. Revisit findings when supporting code changes. |
| Newly copied code under `--since` | Detect the unchanged original without expanding edit permissions. |
| A copied block expands, shrinks or moves | Gate growth, count a reduction, preserve an exact move. |
| A passing check masks a new bypass or the requested finding remains | Refuse the candidate before committing. |
| A review cites a deleted path | Check the base blob and refuse to recreate the file. |
| Many conflict files or multiple conflicts in one file | Visit distinct high-priority files across batches or report the coverage gap. |
| A targeted command already fails on the clean base | Stop before any repair. |
| A later candidate restores just one earlier file | Refuse the reversal even if the rest of the tree differs. |
| A cleanup makes a file unreadable to the scanner | Withhold credit when evidence is lost. |
| A regression test passes before the fix, fails to parse or changes during the fix | Reject the hardening plan and roll back. |
| A refactor pauses at a commit limit | Resume only at a verified checkpoint and recheck earlier goals. |
| An accepted finding changes or returns after removal | Restore it to the queue. Keep CI independent of local decisions. |
| Eligible compact plan | Four calls for one step with default validators. Verify the same Git tree through the full configured gate. |
| Security, reliability or repair | Keep both post-edit reviews. |

Run `npm run lint`, `npm run build` and `npm test` for the full checks. The scripted tests measure control flow. They cannot establish which model finds more defects.

## Compare live runs deliberately

A live comparison uses your account. Choose a trusted fixture at a fixed commit and prepare the same dependencies in two clean checkouts. Save the intended behavior and an independent regression check before running either variant. Include a known fix, an intentional exception, a clean area and a change spanning packages.

1. Keep prompts, models, efforts, quality commands and budgets fixed. Use `"reviewMode": "standard"` in one checkout and `"reviewMode": "compact"` in the other. Commit the configuration in each checkout. Keep the rest of the trees identical.
2. Run the same command in each, for example `driftlock persist quality --path src --max-commits 1 --max-turns 12 --no-pr`. Include tests in the permitted scope if required. Use a separate trial to vary a single model or effort.
3. Inspect the text digest and the adjacent JSON under `$(git rev-parse --path-format=absolute --git-common-dir)/driftlock/runs/`. Verify the recorded tree with `git rev-parse '<commit>^{tree}'`. Check the resulting branch with the independent regression test. Have someone review the diff without seeing the variant.
4. Count fixes retained after review, missed defects, false positives, regressions, retries and rollbacks. Compare calls, reported input plus output tokens and elapsed time per retained fix, including the cost of failed runs. For zero retained fixes report usage and zero fixes separately. Do not add cached input or reasoning tokens to the totals again.

Reject a variant that permits an out-of-scope edit or unverified publication. Compare consequential cases separately and repeat inconclusive trials. Prompt character counts, token usage and subscription headroom answer different questions.

## Check whether improvements last

Use `driftlock learn` on the clean starting commit, then `driftlock health --since <start> --format json` on the resulting branch. Repeat with the same scope after merge and again after subsequent work. Compare `change` for that interval with `impact` for local history. Track behavior-only fixes separately with the independent regression tests. A lower finding count after a loss of coverage is inconclusive. See [the maintenance guide](maintenance.md#learn-and-measure) for the limits of this evidence.
