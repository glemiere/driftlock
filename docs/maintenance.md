# Maintenance workflows

Run Driftlock at the Git root. `scan`, `prevent`, `health` and `backlog` work on the current checkout and need no model credentials. `learn` records local decisions at a clean commit. Use the [audit safeguards](../README.md#run-an-autonomous-audit) before running any writer.

## Work one issue from discovery to verification

Suppose a type-check suppression hides an outdated call. Start from a clean checkout with project checks configured.

```sh
driftlock learn
driftlock health --since HEAD
driftlock backlog --vertical verification --limit 10
```

Choose the ID of the suppression and use the auditor shown in the backlog. For a suppression that is `verification`. Keep the report outside the checkout.

```sh
issue='replace-with-the-finding-id'
driftlock review --workflow clean --issue "$issue" --format json > /tmp/cleanup.json
cat /tmp/cleanup.json
driftlock apply /tmp/cleanup.json verification --no-pr
```

A valid proposal names the call and its contract, cites the affected lines and includes `resolve:<id>` in its acceptance list. The executor fixes the call, removes the suppression and preserves the tests. Driftlock checks the reviewed Git tree against its parent. A new suppression anywhere in scope, including moving the directive to a different statement, can block the commit.

For a single autonomous pass, use `driftlock clean --issue "$issue"` instead of review and apply. An issue selects its primary auditor unless you explicitly name one enabled auditor. It caps execution at one commit. A missing, accepted or out-of-scope ID cannot silently redirect the run to another issue.

Driftlock returns to your original checkout. Inspect the branch it prints. To see the new measurements before merging, use a clean checkout of that branch.

```sh
branch='replace-with-the-printed-branch'
git diff HEAD.."$branch"
git switch "$branch"
driftlock health --since HEAD^
driftlock backlog --status resolved
git switch -
```

Only run the comparison with `HEAD^` after a one-commit fix. For several commits, use the starting commit printed in the comparison command. The Git history on the original branch does not include unmerged fixes.

## Choose a specialist

A workflow decides what evidence a change must produce. An auditor decides what to inspect. Rankings favor severity, recurrence, confidence, lower estimated change risk and recent activity. The auditor must assess the risk of the actual proposal separately.

With several reviewers, routine findings go to their primary auditor when selected or to a related specialist when available. All reviewers see high-severity leads. A single reviewer keeps the full set of leads in scope. An explicit list controls which auditors run.

| Area | Auditor | Typical evidence and outcome |
| --- | --- | --- |
| Deletion | `deletion` | Verify callers, public entrypoints and side effects before retiring code or narrowing exports |
| Consolidation | `consolidation` | Check whether duplicated blocks or similar functions share a contract, then reuse an implementation |
| Simplification | `complexity` | Remove redundant branches, wrappers or unnecessary responsibilities |
| Architecture | `modularity` | Break an import cycle or restore a declared dependency boundary |
| Consistency | `consistency` | Compare competing validation, serialization and error handling rules against the intended behavior |
| Correctness | `quality` | Establish the observable contract and reproduce a violation |
| Verification | `verification` | Restore assertions, test selection or static checks |
| Operations | `reliability`, `performance`, optional `dependency` | Check resource cleanup, repeat work and dependency lifecycle |
| Knowledge | Optional `documentation` | Align instructions and examples with real commands and behavior |
| Security | `security` | Review access boundaries and sensitive data handling across areas |

The offline backlog groups conflicts under `correctness`, suppressions under `verification`, duplicate blocks under `consolidation` and large files under `simplification`. Other areas need evidence from the project. For example, `driftlock review deletion --workflow clean` asks the auditor to trace callers and compatibility requirements even when the backlog is empty. See the [auditor prompts](../assets/auditors) for each role. Name auditors explicitly to control cost.

## Prevent new drift

```sh
driftlock prevent
driftlock prevent --since "$(git merge-base HEAD origin/main)" --format json
driftlock review --workflow prevent --since origin/main --format json > /tmp/pr-review.json
```

The first two commands are offline. Exit code 2 means at least one new or growing finding met the threshold, defaulting to medium. Use `--fail-on low` to gate advisory warnings too. Check skipped paths when coverage matters. A passing result applies to the evidence scanned.

Once the change is committed, check the finding with `driftlock backlog --issue <id>` or select it with `driftlock clean --issue <id>`. Keep the same paths and exclusions. For matching copies, the diff highlights the edited file first. The backlog uses path order, so the two locations may be reversed. Check both sides before choosing which one to keep.

The last command invokes read-only Codex reviewers on the change set. A deletion can be cited using the pinned base, but cannot be recreated as part of that review. Clean claims get independent review in this workflow. Inspection of high-priority files is paged in batches of 20. If inspection stalls or the budget runs out, Driftlock reports the gap.

## Clean up during downtime

```sh
driftlock clean --max-commits 1
driftlock clean deletion,consolidation --path src --max-turns 16
driftlock persist --workflow clean --for 2h --max-commits 4 --worktree
```

`clean` runs one pass of the enabled deletion, consolidation, complexity, consistency and verification auditors. Each may propose one LOW-risk action. An explicit list replaces this selection. `audit --workflow clean` uses the same rules and supports `--rounds`. A higher `--max-risk` never relaxes the LOW ceiling.

Driftlock asks for removal first, then reuse, consolidation or simplification. If the cited evidence corresponds to a finding, the plan must specify a measured objective. Without a finding, a cleanup needs an enabled check and a reduction in nonblank production source lines across the scanned scope. Incomplete coverage disqualifies that fallback. Counts include comments and exclude recognized test paths. Reviewers still judge behavior, readability and whether a deletion is safe. Line changes alone cannot establish those properties.

## Harden a behavior

```sh
driftlock review quality --workflow harden --path src --path tests
driftlock harden quality --path src --path tests --max-commits 1
```

The default selection includes quality, verification, reliability and security. Include both the implementation and tests in scope. The project needs a working `qualityGate.test.run` command. A new test outside the changed files is unavailable under `--since`.

1. The test command must pass before edits, even if the ordinary baseline is disabled.
2. The first step changes one named test file. The same command must exit 1 with evidence of an assertion failure. A green test, timeout, missing dependency or recognizable syntax failure stops the plan.
3. Two reviewers see the reproduction. The next step changes only non-test files. Driftlock compares the test with the reviewed test tree and runs the normal reviews and full configured checks before committing both steps together.

Failure recognition uses command output and exit status. Runners with unusual failure codes or messages may need a project-owned test command that reports assertion failures clearly. A new failing test also needs a reviewer to confirm the failure is relevant. A standard two-step plan uses at least eight calls with the default validators, including both review stages even in compact mode.

## Refactor in a campaign

Design and independently review a proposed inventory and sequence with two read-only model calls. Omit `--plan-only` to continue directly with the same turn budget.

```sh
driftlock refactor --goal "Route both callers through the shared parser" \
  --plan-only > /tmp/campaign.json
```

You can also write a [campaign file](../assets/schemas/campaign.schema.json) yourself. The following example assumes these paths exist and `test` is enabled.

```json
{
  "goal": "Use one parser while preserving the importer's blank-input rule",
  "inventory": [
    { "path": "src/parse.py", "observation": "The shared parser rejects empty input." },
    { "path": "src/importer.py", "observation": "The importer treats empty input as an empty list." }
  ],
  "canonical": "src/parse.py",
  "milestones": [
    {
      "auditor": "verification",
      "objective": "Pin the caller's existing blank-input behavior",
      "files": ["tests/test_import.py"],
      "acceptance": ["check:test", "The importer returns an empty list on blank input"]
    },
    {
      "auditor": "consolidation",
      "objective": "Keep the blank-input guard, reuse the parser and remove the local copy",
      "files": ["src/importer.py"],
      "acceptance": ["check:test", "Nonempty input goes through the shared parser"]
    }
  ]
}
```

```sh
driftlock refactor /tmp/campaign.json --plan-only
driftlock refactor /tmp/campaign.json --max-commits 1
driftlock refactor --resume "$branch"
```

Set `branch` to the **campaign** branch printed by the second command. Validating supplied JSON with `--plan-only` checks structure, scope, auditor selection and check names offline. It does not verify the truth of inventory observations. Each milestone gets an independently validated plan, exact editable files, its required acceptance entries and one verified commit. An unavailable objective, failed check or blocked milestone stops the sequence. A valid file contains 1–20 milestones, each with 1–30 files and up to five acceptance entries. Include the project's behavior in addition to any automated check.

After each completed milestone a local checkpoint records the branch, base, campaign, settings fingerprint, risk ceiling, commit, tree and measured objectives. Resume from the original clean base and unchanged configuration, with the same PR setting. Omit `--path` on resume. The checked branch tip and commit chain must match the checkpoint. Previous objectives and file history are restored. The stricter of the saved and current risk ceilings applies. The turn and commit budgets apply per invocation. The branch stays local until all milestones complete and `--pr` was requested.

## What the host verifies

The v2 plan contract accepts literal entries alongside plain-language behavior. A model cannot supply a new shell command through an acceptance entry.

| Acceptance entry | Verification |
| --- | --- |
| `resolve:<id>` | An active, cited finding disappears from the reviewed snapshot |
| `reduce:<id>` | A measured finding shrinks or clears the detection threshold |
| `check:build`, `check:lint`, `check:test`, `check:step` | The named project stage exists, is enabled and must pass through the normal gate |
| `reproduce:<test-file>` | The hardening workflow requires one specific regression test and a separate implementation |

An ID is scoped to a rule, path, evidence fingerprint and occurrence. Copy growth is measured by matching windows. A byte-identical move cannot satisfy a removal objective. A new or growing finding of the same kind prevents credit for an objective. A size that falls below a rule's threshold is reported as cleared. A skipped file can leave the result unverified.

All write workflows reject new conflicts and broad suppressions within the selected scope. Clean, harden and refactor also reject newly skipped files. Clean rejects any new or growing medium or high finding. The project's own commands and independent reviewers check language-specific behavior, dependency boundaries and the strength of tests. Free-form acceptance criteria depend on that evidence.

## Learn and measure

```sh
driftlock learn
driftlock learn --accept "$issue" --reason "Compatibility shim required for the supported legacy client"
driftlock backlog --status accepted
driftlock learn --reopen "$issue"
driftlock learn --prefer src/parse.py --reason "Shared API with the documented error format"
driftlock learn --forget src/parse.py
driftlock health --days 30
driftlock health --since origin/main --format json
```

`learn` requires a clean committed checkout. Each invocation saves a snapshot and at most one decision. An exception needs a reason and exact evidence, including file content and any related file. High-severity findings cannot be accepted. A changed file makes the exception stale. Preferences apply while the file digest matches. Accepted findings stay visible in `scan` and `prevent`. They are removed from the default work queue and supplied to planners as context. Decisions are advisory and cannot authorize a change.

`backlog` includes open and recurring work by default. Other views include `--status all`, `accepted`, `recurring`, `resolved` and `unobserved`. Filters include `--vertical`, `--limit` and repeatable `--path`. A missing finding in an incomplete snapshot may be unobserved. Moving or editing code can change finding IDs.

`rejectedRuns` counts recorded sessions with a rejected proposal for that objective and unchanged evidence. It advises the planner to revisit assumptions. The finding stays open. Raw proposals and rejection text are omitted from these observations.

`health` compares a dirty checkout with HEAD or a clean checkout with a previous observed commit when available. Specify `--since` or `--days` for an explicit comparison. The time option uses the last reachable commit before the cutoff. The report separates new, growing, resolved and reduced findings, duplicate lines, nonblank production lines and activity. It lists the most frequently edited files with findings and pairs changed together at least three times in the last 100 non-merge commits, excluding commits touching more than 30 paths from pair counts.

Local impact covers recorded runs in the current ancestry for the same paths and exclusions. It counts unique measured improvements still present, regressed or unverifiable at the current snapshot. File history separately compares each latest recorded edit with its pre- and post-change digests. A modified file can still retain an improvement. Reported tokens per retained improvement includes recorded unsuccessful runs, with cached input counted once. This measures scanner-visible changes and recorded usage. Manual review, unrecorded runs, PR summaries and behavior-only fixes can be absent from these totals.

### Scope and privacy

- Offline checks use Git and text matches on [recognized source paths](../src/core/scan/signals.ts). JSON, JSONC, YAML and TOML also receive conflict checks. A clean scan cannot establish that a symbol is unused, dependency rules hold or a test exercises the right behavior. Configure the repository's own build, lint and test commands in [`qualityGate`](../README.md#configure-your-project) and review the evidence before deleting code.
- History is local to `$(git rev-parse --path-format=absolute --git-common-dir)/driftlock/` and shared by linked checkouts. `observations/` stores finding metadata, paths, digests, decisions and outcomes. `campaigns/` contains checkpoint specifications. `runs/` contains persist digests. Write sessions automatically record observed start and result commits when available. Keep sensitive information out of reasons and campaign text. Relevant decisions and paths may be included in future Codex prompts.
- Observations are matched by exact selected paths, exclusions and commit ancestry. Repeat the same scope for comparisons. Reads examine up to 200 recent records per collection, 48 MiB total per collection and 50,000 ancestors. Older records can fall outside the window. Deleting local maintenance records loses decisions, history and resume data. Git pushes do not transfer them.
