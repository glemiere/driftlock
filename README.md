# Driftlock

Driftlock helps teams spot code drift across a stream of AI-assisted changes. Check a diff locally, ask specialized Codex reviewers for evidence, and choose which fixes to run on a separate branch.

| Command | What you get | Writes to the checkout | Uses Codex |
| --- | --- | --- | --- |
| `scan` | Source findings and Git activity, optionally compared with a commit | No | No |
| `review` | Validated plans with evidence, affected files, risk and steps | No | Yes, read-only threads |
| `apply` | One selected plan revalidated against the reviewed commit | Yes | Yes |
| `audit` | A bounded run that plans, applies and checks changes | Yes | Yes |
| `persist` | Repeated cleanup passes during downtime, with a saved digest | Yes | Yes |
| `init` | A full configuration template | Config only | No |

## Try it locally

Use Node.js 22 or newer and Git. From this checkout, run the following to install dependencies, build the CLI and scan your uncommitted changes.

```sh
npm ci
node dist/cli/index.js scan --since HEAD
node dist/cli/index.js scan --format html > /tmp/driftlock.html
```

Open the HTML file locally. Filter by rule, severity or file, select a location to copy it, or use **Copy brief** to give your coding agent the findings on the current page. The report is self-contained. No server or Codex account is needed.

To try this build on another project, run `npm link` from this checkout and then run `driftlock` from that project's Git root. The examples below assume the command is on your PATH. An existing Codex login is needed for the AI commands. The SDK supplies its Codex executable. GitHub CLI is only needed for PR automation.

## Put downtime to work

Run `driftlock persist security` to spend a session on security fixes. Choose one auditor, a comma-separated list, or omit the list to cycle through all enabled auditors. Custom auditors work the same way.

```sh
driftlock persist security
driftlock persist security,reliability --max-commits 5
driftlock persist complexity,modularity --path packages/api --for 3h
driftlock persist --until 08:00 --reserve 20% --max-turns 200
```

Start in a clean, trusted Git checkout with the project's build, lint and test commands configured. Leave the process running in the foreground. Use a separate worktree if you plan to keep editing. Each accepted plan gets a commit on the same local `driftlock/*` branch. Each new pass sees the updated code.

**Stopping rules.** The first limit reached wins. A full pass without a commit ends the session early. Press `q` in the terminal UI to finish the current auditor and stop. Driftlock never waits for your quota to reset.

| Option | Effect |
| --- | --- |
| `--for 1h30m` | Set a duration in hours, minutes or seconds |
| `--until 08:00` | Use the next occurrence of a 24-hour local time. Choose this or `--for`. |
| `--max-commits 20` | Stop after 20 verified plans |
| `--max-turns 200` | Allow up to 200 Codex calls across all passes. Defaults to 60, including validators and retries. |
| `--max-tokens 500000` | Count reported input plus output tokens. Cached input is included once. |
| `--reserve 20%` | Stop when any available primary or secondary window of the default Codex quota has 20% or less remaining |

Time, token and reserve limits are checked between Codex calls. An active turn can cross a threshold. Quality checks and cleanup can finish afterward. `--reserve` queries the [Codex app server](https://developers.openai.com/codex/app-server/) before branch creation and each turn. It requires an account that reports usage windows. If the reading fails, Driftlock stops. Account percentages include other activity and can change at reset. Token totals measure this run and do not predict subscription charges.

**Keeping the loop useful.** Planners get recent outcomes and a prompt to inspect untouched modules within scope. Repeating the same action on the same files skips that proposal. Driftlock also rejects a staged snapshot that would return the entire repository to an earlier state in this session. These checks cannot detect every partial reversal. A failed auditor sits out later passes. Other selected auditors can continue after a clean rollback.

**Reviewing the result.** The terminal digest lists commits, stop reasons, token usage and a Git comparison command. After a branch is created, a copy is saved in the worktree's Git directory under `driftlock/runs/`. A normal limit stop exits successfully. An unfinished edit is rolled back and reported as a failure. Unexpected paths or checkout movement stop automated cleanup for inspection. Earlier commits remain available.

The [audit safeguards](#run-an-autonomous-audit) apply, including `--since`, `--path`, and the default medium risk ceiling. Persist skips automatic baseline repairs and stays local even if a project enables PRs for audits. Pass `--pr` explicitly to publish after a successful session. The PR lists the commits without spending another turn.

## Gate new drift in CI

```sh
driftlock scan --since origin/main --fail-on medium
driftlock scan --since origin/main --format sarif > /tmp/driftlock.sarif
driftlock scan --path packages/api --path packages/shared --format json
```

Without `--since`, results cover all selected source files in the working tree. With it, Driftlock compares a specific Git commit with the current working tree, including staged, unstaged and non-ignored untracked files. Make sure CI has fetched the base. For a feature branch, use `--since "$(git merge-base HEAD origin/main)"` to compare against its fork point.

The comparison matches finding fingerprints and their counts. Moving a suppression down ten lines leaves its count unchanged. Adding a second one in that file produces one new finding. Copies are indexed across the selected scope, so a new file can match an unchanged file. Existing findings and resolved findings do not fail the comparison. See [this repository's workflow](.github/workflows/ci.yml) for a pull request check that needs no model credentials.

| Severity | Rule | What the scanner looks for |
| --- | --- | --- |
| High | `merge-conflict` | Complete, unresolved conflict marker blocks |
| Medium | `suppression` | Type-check bypasses and broad lint suppressions such as `@ts-ignore`, `eslint-disable` and `noqa` |
| Medium | `duplicate-block` | 10 matching trimmed code lines, with at least 160 characters and five distinct lines |
| Low | `large-file` | More than 500 nonblank lines |

These are review leads. A copied example may be intentional. File activity counts touches in the last 100 non-merge commits and helps prioritize frequently edited code. It has no effect on severity.

- **Exit codes** are `0` for a completed scan, `1` for an error and `2` for a finding at or above `--fail-on low|medium|high`. Without a threshold, findings are informational.
- **Reports** support `--format text|json|html|sarif`. `--limit` affects text only. JSON includes commit IDs, skipped files, findings, resolved items, existing counts and activity.
- **Coverage** uses a [source extension list](src/core/scan/signals.ts), skipping common vendor, generated and minified paths. Links, sparse entries, binaries and files over 512 KiB are skipped. A scan stops above 64 MiB of selected source per snapshot or 50,000 findings. Split large repos by repeating `--path` or run concurrent jobs on separate packages. Each job only detects copies inside its selected scope.

## Review, inspect, apply

```sh
driftlock review complexity,quality --since origin/main --jobs 2 --max-turns 16 \
  --format json > /tmp/driftlock-review.json
cat /tmp/driftlock-review.json
driftlock apply /tmp/driftlock-review.json complexity --max-risk low --no-pr
```

Review runs read-only planners in parallel, with a default of two and a maximum of eight. It supplies local findings and frequently changed files as leads. With `--since`, the AI workflow scopes both scan hints and proposed edits to changed files. An empty diff costs zero turns. For more than 250 changed paths or a path list over 24,000 characters, narrow the review with `--path`. Omit `--since` to allow related files, such as tests, within your selected directories.

Each auditor returns a plan, a reason for no work, or a failure. Progress goes to stderr and the report goes to stdout. Failed reviews exit nonzero and retain successful results. Use a report file outside the checkout to keep the tree clean. A dirty-tree review is informational only.

Inspect the plan first. Only apply reports you trust. Reports are editable JSON. `apply` requires a clean checkout at the same commit as a clean review. It checks the plan against the recorded scope, current exclusions, risk limit, schema and plan validators. If validation fails, it stops. It never asks the planner to substitute different work. One invocation applies one auditor's plan, which can contain up to three actions.

## Run an autonomous audit

```sh
driftlock audit modularity,consistency --path packages/api --max-commits 1 --no-pr
driftlock audit quality --rounds 2 --max-turns 24 --max-risk medium
```

Run write commands only in trusted repositories. Quality commands and Git hooks run on the host. Use a separate Git worktree for other agents editing the same project. Driftlock can identify unexpected paths or checkout changes, but cannot distinguish concurrent edits to the same approved file.

1. Driftlock requires a clean working tree and creates a local `driftlock/*` branch. Branch creation failure stops the run.
2. It runs the configured baseline commands before making edits. A red baseline stops execution by default.
3. Planners propose small changes. Every action needs evidence, explicit files and one to five steps. Plans above the risk limit stop that auditor.
4. Codex edits the working tree. Driftlock compares actual Git changes against the plan, validates the executor result and file snapshots, then runs the configured quality commands. Repairs repeat these checks.
5. Each passing plan receives a local commit after a final quality check. Failed steps trigger a scoped rollback. Unexpected changes or branch movement stop automatic cleanup so you can inspect the checkout.
6. On a clean finish Driftlock restores the original checkout and prints the branch and comparison command. `--pr` enables push and PR creation after a successful run. `--no-pr` overrides an existing project's PR setting.

| Control | Default | Effect |
| --- | --- | --- |
| `--rounds` | 1 | Maximum auditor passes. An empty pass or a pass with failures ends the loop. |
| `--max-commits` | No additional cap | Stops before another auditor once this many plans are committed |
| `--max-turns` | 60 | Shared limit on Codex calls across the command, including validators and retries |
| `--max-risk` | `medium` | Highest accepted plan risk, one of `low`, `medium` or `high` |
| `--debug` | Off | Writes audit logs to a private temporary directory |

The turn limit counts SDK calls. Token counts come from completed turns. Usage and duration per turn vary. Press `q` in the audit TUI to request a stop after the current auditor. Use `TUI_DISABLE=1` for plain logs.

## Configure your project

The defaults are in [config.default.json](config.default.json). Use `driftlock init` to copy the full template, or create a smaller `driftlock.config.json` with just the overrides. Commit the file before running a write command.

```json
{
  "exclude": ["vendor", "packages/api/generated"],
  "qualityGate": {
    "build": { "run": "npm run typecheck" },
    "lint": { "run": "npm run lint" },
    "test": { "run": "npm test" },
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
- Default auditors cover complexity, consistency, modularity, performance, quality, reliability and security. Dependency and documentation are opt-in. Customize [auditor prompts](assets/auditors), [validators](assets/validators) and [formatters](assets/formatters). The required `plan` validator runs first, followed by any additional auditor validators in order.
- **Model defaults** follow the [Codex model guide](https://learn.chatgpt.com/docs/models?surface=cli). GPT-6.2 Sol handles general work. GPT-6.3 Astra handles security and reliability. Both use medium reasoning for planning, edits and repairs and low reasoning for plan and code validation. GPT-6 Luna uses high reasoning for executor output checks and audit PR summaries.
- **Project overrides** can select a single model for all stages. For example, a minimal `driftlock.config.json` containing `{"model":"auto"}` uses Codex's own model selection. Explicit models on auditors, validators and formatters still apply, including those in a full template created with `driftlock init`. Check model availability for your account before an unattended run.
- Quality stages run build, lint and test in order. Configure these commands for your stack. Each enabled stage has a 20-minute timeout by default. `maxValidationRetries` limits passes attempted until the first success. `turnTimeoutMs` controls the separate Codex turn timeout.
- `maxPlanRetries` controls plan revisions. `maxRegressionAttempts` and `maxThreadLifetimeAttempts` bound repairs and executor calls per step. Setting either to zero removes that individual cap. The overall CLI turn budget still applies.
- `runBaselineQualityGate` defaults to true. `baselines.quality.enabled` opts into automatic baseline repairs for unrestricted audits. Scoped audits and saved plans never repair unrelated baseline failures.
- **Upgrading** from an existing full config preserves its explicit PR, baseline repair and model settings. Check them before the first run. The new defaults keep changes local and baseline repairs off.

See the [config schema](assets/schemas/config.schema.json) and [plan schema](assets/schemas/plan.schema.json) for the full contracts.

## Development

Run `npm ci`, `npm run lint` and `npm test`. The tests use temporary Git repositories and simulated Codex streams. No model credits or GitHub credentials are needed.

Driftlock grew out of [Software and Thermodynamics](https://will.lemiere.io/articles/software-and-thermodynamics-a-change-of-paradigm-in-the-era-of-ai) by Will Le Miere.
