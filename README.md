# Driftlock

Driftlock helps teams keep a codebase maintainable across a stream of AI-assisted changes. Gate a diff, find a cleanup worth doing, then verify the improvement on a separate branch. Start offline with `driftlock health` and `driftlock backlog`.

## Choose a workflow

| Goal | Start here | What counts as progress |
| --- | --- | --- |
| Prevent drift in a PR | `driftlock prevent --since origin/main` | No new or growing findings at the selected severity |
| Clean up existing code | `driftlock clean --issue <id>` | One LOW-risk fix with a measured result |
| Refactor across files | `driftlock refactor --goal "Unify the parsers" --plan-only` | An inventory and ordered, independently verifiable milestones |
| Harden behavior | `driftlock harden quality --max-commits 1` | A regression test that fails before the fix and passes afterward |
| Learn from the repository | `driftlock learn` | A local record of findings, exceptions, preferred implementations and recurrences |

See the [maintenance guide](docs/maintenance.md) for a worked example, a campaign file, the scope of each specialist and how to interpret the numbers.

| Command | What you get | Writes to the checkout | Uses Codex |
| --- | --- | --- | --- |
| `scan` | Source findings and Git activity, optionally compared with a commit | No | No |
| `prevent` | A comparison gate, defaulting to `--since HEAD --fail-on medium` | No | No |
| `health`, `backlog` | Trends, recurring issues and prioritized work | No | No |
| `learn` | A snapshot or one decision at a clean commit | Git metadata only | No |
| `review` | Validated plans with evidence, affected files, risk and steps | No | Yes, read-only threads |
| `apply` | One selected plan revalidated against the reviewed commit | Yes | Yes |
| `audit` | A bounded run that plans, applies and checks changes | Yes | Yes |
| `clean`, `harden` | Specialized audits with additional verification | Yes | Yes |
| `refactor` | A staged campaign with resumable checkpoints | Unless `--plan-only` | Except when checking supplied JSON offline |
| `persist` | Repeated cleanup passes during downtime, with a saved digest | Yes | Yes |
| `init` | A full configuration template | Config only | No |

## Try it locally

Use Node.js 22 or newer and Git. From this checkout, run the following to install dependencies, build the CLI and scan your uncommitted changes.

```sh
npm ci
node dist/cli/index.js scan --since HEAD
node dist/cli/index.js backlog --limit 5
node dist/cli/index.js health --since HEAD
node dist/cli/index.js scan --format html > /tmp/driftlock.html
```

Open the HTML file locally. Filter by rule, severity or file, select a location to copy it, or use **Copy brief** to give your coding agent the findings on the current page. The report is self-contained. No server or Codex account is needed.

To try this build on another project, run `npm link` from this checkout and then run `driftlock` from that project's Git root. The examples below assume the command is on your PATH. An existing Codex login is needed for the AI commands. The SDK supplies its Codex executable. GitHub CLI is only needed for PR automation.

## Put downtime to work

Run `driftlock persist security` to spend a session on security fixes. Choose one auditor, a comma-separated list, or omit the list to cycle through all enabled auditors. Custom auditors work the same way.

```sh
driftlock persist security
driftlock persist --workflow clean --max-commits 3 --for 1h
driftlock persist security,reliability --max-commits 5
driftlock persist security --worktree --reserve 20% --max-commits 3
driftlock persist complexity,modularity --path packages/api --for 3h
driftlock persist --until 08:00 --reserve 20% --max-turns 200
```

Start in a clean, trusted Git checkout with the project's build, lint and test commands configured. Leave the process running in the foreground. Each accepted change gets a commit on the same local `driftlock/*` branch. Each new pass sees the updated code.

**Working while Driftlock runs.** With `--worktree`, Driftlock creates a temporary linked checkout from your clean starting commit. You can keep working in the original checkout. Git only checks out tracked files, so make sure your quality commands can run without local dependencies or secrets from ignored files. Driftlock removes a clean temporary checkout at the end and keeps the branch. If it cannot safely clean up, it prints the location for inspection. Worktrees share Git metadata and host access. Use trusted projects and commands.

**Stopping rules.** The first limit reached wins. A full pass without a commit ends the session early. Press `q` in the terminal UI to finish the current auditor and stop. Driftlock never waits for your quota to reset.

| Option | Effect |
| --- | --- |
| `--for 1h30m` | Set a duration in hours, minutes or seconds |
| `--until 08:00` | Use the next occurrence of a 24-hour local time. Choose this or `--for`. |
| `--max-commits 20` | Stop after 20 verified plans |
| `--max-turns 200` | Allow up to 200 Codex calls across all passes. Defaults to 60, including validators and retries. |
| `--max-tokens 500000` | Count reported input plus output tokens. Cached input is included once. |
| `--reserve 20%` | Stop when any available primary or secondary window of the default Codex quota has 20% or less remaining |

Time, token and reserve limits are checked between Codex calls. An active turn can cross a threshold. Quality checks and cleanup can finish afterward. `--reserve` queries the [Codex app server](https://developers.openai.com/codex/app-server/) before branch creation and each turn. It requires an account that reports usage windows. Driftlock reuses a local connection and stops if a required reading fails or is ambiguous. With `--max-tokens`, missing usage after a turn starts prevents further calls. Account percentages include other activity and can change at reset. Token totals measure this run and do not predict subscription charges.

**How Driftlock picks work.** Each auditor gets relevant findings, frequently changed files, prior decisions and reported coverage. Driftlock refreshes the index after each commit. If the initial scan exceeds its limits, planning falls back to a smaller sample and flags limited coverage. A repeated finding can be reconsidered after its supporting files change. Driftlock checks outstanding high-severity files in batches before declaring a pass complete. It refuses to restore an earlier Git tree or an earlier version of a single file in the same session.

**What to expect at a limit.** Driftlock checks that the remaining calls cover every required edit and review before it starts writing. Deferring untouched work at a limit is a normal stop. An admitted call that fails, a blocked auditor or an unfinished edit makes the run fail and prevents automatic publication. Other selected auditors can continue after a safe rollback. Earlier verified commits remain local.

**Reviewing the result.** The digest shows verified objectives, net changes from the start, coverage, unresolved work, stop reason, usage by role and a Git comparison command. Driftlock saves private text and JSON files under `$(git rev-parse --path-format=absolute --git-common-dir)/driftlock/runs/`. The JSON records requested model and effort, thread ID when available, auditor, pass, duration, prompt length, usage, streamed turns, call status, model decision and verified Git IDs. Cached input and reasoning counts are components of the reported totals. Routine metrics omit prompts and source code. Treat debug logs as sensitive.

The [audit safeguards](#run-an-autonomous-audit) apply, including `--since`, `--path`, and the default medium risk ceiling. Persist skips automatic baseline repairs and stays local even if a project enables PRs for audits. Pass `--pr` explicitly to publish after a successful session. The PR lists the commits without spending another turn.

## Gate new drift in CI

```sh
driftlock prevent --since origin/main
driftlock scan --since origin/main --format sarif > /tmp/driftlock.sarif
driftlock scan --path packages/api --path packages/shared --format json
```

By default, `scan` covers all selected files in the working tree. With `--since`, Driftlock compares a specific Git commit with the current working tree, including staged, unstaged and non-ignored untracked files. Make sure CI has fetched the base. For a feature branch, use `--since "$(git merge-base HEAD origin/main)"` to compare against its fork point.

`prevent` is shorthand for `scan --since HEAD --fail-on medium`. Override the base in CI. Driftlock pairs individual findings, tracks byte-identical file moves and checks what a line suppression covers. Copies can match unchanged files. Growing a copied block can fail the gate even if the finding count stays flat. Shortening a retained block counts as a reduction. See [this repository's workflow](.github/workflows/ci.yml) for a pull request check that needs no model credentials.

| Severity | Rule | What the scanner looks for |
| --- | --- | --- |
| High | `merge-conflict` | Complete conflict markers in source or JSON, JSONC, YAML and TOML |
| Medium | `suppression` | Type-check bypasses and broad lint suppressions such as `@ts-ignore`, `eslint-disable` and `noqa` |
| Medium | `duplicate-block` | 10 matching trimmed code lines, with at least 160 characters and five distinct lines |
| Low | `large-file` | More than 500 nonblank lines |

The scanner uses Git and the same text checks across source languages. Findings are review leads. A copied example may be intentional. Use the [project's checks](#configure-your-project) and reviewers to verify callers, dependency rules and behavior. File activity counts touches in the last 100 non-merge commits and helps prioritize frequently edited code. It has no effect on severity.

- **Exit codes** are `0` for a completed scan, `1` for an error and `2` for a finding at or above `--fail-on low|medium|high`. Without a threshold, findings are informational.
- **Reports** support `--format text|json|html|sarif`. `--limit` affects text only. JSON includes commit IDs, skipped files, findings, resolved items, existing counts and activity. When comparing revisions, `findings` includes new warnings and growth. `grew` counts the growth cases. Measured increases and reductions include `previousSize` and `size`.
- **Coverage** uses a [source extension list](src/core/scan/signals.ts), skipping common vendor, generated and minified paths. Links, sparse entries, binaries and files over 512 KiB are skipped. A scan stops above 64 MiB of selected source per snapshot or 50,000 findings. Split large repos by repeating `--path` or run concurrent jobs on separate packages. Each job only detects copies inside its selected scope.

## Review, inspect, apply

```sh
driftlock review complexity,quality --since origin/main --jobs 2 --max-turns 16 \
  --format json > /tmp/driftlock-review.json
cat /tmp/driftlock-review.json
driftlock apply /tmp/driftlock-review.json complexity --max-risk low --no-pr
```

Review runs read-only planners in parallel, with a default of two and a maximum of eight. It supplies local findings and frequently changed files as leads. With `--since`, Driftlock can compare a changed file with unchanged code inside the selected directories to find copies. Edit permission stays limited to the changed files. An empty diff costs zero turns. For more than 250 changed paths or a path list over 24,000 characters, narrow the review with `--path`. Omit `--since` to allow related files, such as tests, within your selected directories.

Each auditor reports the files it inspected and any gaps. A plan separates issue severity from change risk and includes line-level evidence and acceptance checks. A clean result must explain what was checked in scope. Security, reliability and outstanding high-priority leads also get an independent review of clean claims. Blocked or inconclusive results are reported separately. Progress goes to stderr and the report goes to stdout. Failed reviews exit nonzero and retain successful results. Use a report file outside the checkout to keep the tree clean. A dirty-tree review is informational only.

Inspect the plan first. Only apply reports you trust. Reports are editable JSON. `apply` requires a clean checkout at the same commit as a clean review. It checks the plan against the recorded scope, current exclusions, risk limit, schema and plan validators. If validation fails, it stops. It never asks the planner to substitute different work. One invocation applies one auditor's plan, which can contain up to three actions.

## Run an autonomous audit

```sh
driftlock audit modularity,consistency --path packages/api --max-commits 1 --no-pr
driftlock audit quality --rounds 2 --max-turns 24 --max-risk medium
```

Run write commands only in trusted repositories. Quality commands and Git hooks run on the host. Use a separate Git worktree for other agents editing the same project. Driftlock can identify unexpected paths or checkout changes, but cannot distinguish concurrent edits to the same approved file.

1. Driftlock requires a clean working tree and creates a local `driftlock/*` branch. Branch creation failure stops the run.
2. It runs the configured baseline commands before making edits. A red baseline stops execution by default.
3. Driftlock checks a proposal's scope, risk, cited paths and line ranges before sending it to an independent plan reviewer. Each action lists its own editable files, acceptance criteria and one to five steps.
4. Codex edits only the files approved for that action. Driftlock checks the executor's account against Git. A claim that a step is already satisfied must have supporting evidence, zero edits and independent approval.
5. After any configured formatting, reviewers see the cumulative Git diff and earlier requirements. Driftlock constructs this candidate in a private Git index. It stops on binary, unreadable or oversized diffs (over 256 KiB). The final step runs the full configured quality gate once. A failing reviewer connection never triggers a code repair.
6. Driftlock compares the exact parent and reviewed tree, verifies declared finding objectives and refuses new conflicts and broad suppressions. The staged and committed trees must match the reviewed tree. Failed steps trigger scoped rollback. Unexpected paths, changed checkouts or a hook-altered commit require local inspection and prevent publication.
7. On a clean finish Driftlock restores the original checkout and prints the branch and comparison command. `--pr` enables push and PR creation after a successful run. `--no-pr` overrides an existing project's PR setting.

| Control | Default | Effect |
| --- | --- | --- |
| `--rounds` | 1 | Maximum auditor passes. An empty pass or a pass with failures ends the loop. |
| `--max-commits` | No additional cap | Stops before another auditor once this many plans are committed |
| `--max-turns` | 60 | Shared limit on Codex calls across the command, including validators and retries |
| `--max-risk` | `medium` | Highest accepted plan risk, one of `low`, `medium` or `high` |
| `--debug` | Off | Writes audit logs to a private temporary directory |

The turn limit counts SDK calls, including retries. A new single-step plan with the default validators normally needs **five calls** for planning, plan review, editing, checking the executor report and reviewing the diff. Each extra step requires three more. Saved plans skip generation. Token counts come from completed turns. Press `q` in the audit TUI to request a stop after the current auditor. Use `TUI_DISABLE=1` for plain logs.

## Configure your project

The defaults are in [config.default.json](config.default.json). Use `driftlock init` to copy the full template, or create a smaller `driftlock.config.json` with just the overrides. Commit the file before running a write command.

Set `qualityGate` to the commands your project already uses in CI. The template uses npm scripts. A project with a Makefile could use these overrides.

```json
{
  "exclude": ["vendor", "packages/api/generated"],
  "qualityGate": {
    "build": { "run": "make build" },
    "lint": { "run": "make lint" },
    "test": { "run": "make test" },
    "timeoutMs": 600000
  },
  "auditors": {
    "consistency": { "enabled": false },
    "documentation": { "enabled": true },
    "contracts": {
      "enabled": true,
      "path": "./.ai/auditors/contracts.md",
      "validators": ["plan"]
    }
  }
}
```

- Objects merge recursively and arrays replace defaults. Paths are literal files or directories. Exclusions filter local scans, constrain prompts and block out-of-scope commits. They are not a filesystem sandbox for Codex or host commands.
- Default auditors cover deletion, consolidation, verification, complexity, consistency, modularity, performance, quality, reliability and security. Dependency and documentation are opt-in. Customize [auditor prompts](assets/auditors), [validators](assets/validators) and [formatters](assets/formatters). The required `plan` validator runs first, followed by any additional auditor validators in order.
- **Model defaults** follow the [Codex model guide](https://learn.chatgpt.com/docs/models?surface=cli). GPT-6.2 Sol handles general work. GPT-6.3 Astra handles security and reliability. Both use medium reasoning for planning, edits and repairs and low reasoning for plan and code validation. GPT-6 Luna uses high reasoning for executor output checks and audit PR summaries.
- **Project overrides** can select a single model for all stages. For example, a minimal `driftlock.config.json` containing `{"model":"auto"}` uses Codex's own model selection. Explicit models on auditors, validators and formatters still apply, including those in a full template created with `driftlock init`. Check model availability for your account before an unattended run.
- **Capability checks** use the configured provider's paginated model catalog before the first turn. An explicitly unsupported reasoning effort stops setup. An unavailable catalog or unlisted model produces a warning and preserves your selection. Use `formatters.executeStep.fixRegressionModel` and `fixRegressionReasoning` for repair-specific settings.
- **Review cost** defaults to `"reviewMode": "standard"`. Opt into `"compact"` to combine the two post-edit reviews into one independent diff review when every action has `LOW` change risk and `MINOR` severity. This can bring a one-step plan to four calls. Security, reliability, baseline fixes and repairs keep both reviews. Both modes require plan review and the same configured quality checks.
- **Quality checks** run build, lint and test in order. An optional `qualityGate.step` command such as `"npm run test:focused"` runs on the baseline and before each diff review. It replaces the full gate on intermediate steps only. The first hardening step uses the configured test command to prove the failure. The final step still runs the full gate after review. `qualityGate.lintAutoFix` may run before review for Prettier failures. Later checks must leave the reviewed tree unchanged. Only configured commands run as checks. Model-proposed acceptance criteria are never executed as shell commands.
- Each enabled stage has a 20-minute timeout by default. `maxValidationRetries` caps attempts for transient check failures. `turnTimeoutMs` controls the separate Codex turn timeout.
- `maxPlanRetries` controls plan revisions. `maxRegressionAttempts` and `maxThreadLifetimeAttempts` bound repairs and executor calls per step. Setting either to zero removes that individual cap. The overall CLI turn budget still applies.
- `runBaselineQualityGate` defaults to true. `baselines.quality.enabled` opts into automatic baseline repairs for unrestricted audits. Scoped audits and saved plans never repair unrelated baseline failures.
- **Upgrading** from an existing full config preserves its explicit PR, baseline repair and model settings. Check them before the first run. The new defaults keep changes local and baseline repairs off.

### Upgrading saved reviews and custom prompts

Run `driftlock review --format json` again for **version 2** reports. Version 1 approvals lack the evidence and acceptance checks required by `apply`. Changing the version field alone cannot migrate them.

If you maintain your own prompts or schemas, align them with the bundled [config schema](assets/schemas/config.schema.json) and these contracts.

| Role | Required output |
| --- | --- |
| [Planner](assets/schemas/plan.schema.json) | `disposition` replaces `noop`. Include `inspected` and `skipped`. Each action needs severity, change risk, acceptance checks and evidence with a file, symbol, line range and observation. |
| [Executor](assets/schemas/execute-step.schema.json) | Return `changed`, `already_satisfied`, `blocked` or `failed` as the `outcome`, plus mode, summary, evidence, files written and any required paths. Git supplies the patch. |
| [Validators](assets/schemas/validate-plan.schema.json) | Return a `verdict` of `approved`, `rejected` or `insufficient_evidence` and a reason. |

## Development

Run `npm ci`, `npm run lint` and `npm test`. The tests use temporary Git repositories and simulated Codex streams. No model credits or GitHub credentials are needed. See [Evaluating the audit loop](docs/evaluation.md) for focused regression checks and a way to compare review modes.

Driftlock grew out of [Software and Thermodynamics](https://will.lemiere.io/articles/software-and-thermodynamics-a-change-of-paradigm-in-the-era-of-ai) by Will Le Miere.
