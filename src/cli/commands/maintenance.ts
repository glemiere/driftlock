import { loadConfig } from "../../core/config-loader";
import { git } from "../../core/git/git-cli";
import { assertCleanWorkingTree } from "../../core/git/git-manager";
import { readWorktreeChanges } from "../../core/git/worktree";
import { analyze, type Analysis } from "../../core/scan/analysis";
import { readCurrent, resolveScope } from "../../core/scan/repository";
import { backlog, disposition, knowledge, preferences } from "../../core/maintenance/backlog";
import { health } from "../../core/maintenance/health";
import { profile, readObservations, remember, snapshot, type Decision, type Observation } from "../../core/maintenance/observations";
import { pinned } from "../../core/maintenance/record-run";
import { redactDiagnostics } from "../../core/utils/prompt";
import { plain } from "./scan";

type View = { path?: string[]; format: "text" | "json" };
type Learn = View & { accept?: string; reopen?: string; prefer?: string; forget?: string; reason?: string };

async function context(options: View & { since?: string }) {
  const cwd = process.cwd();
  const { exclude } = await loadConfig({ mode: "scan" });
  const scope = await resolveScope(cwd, { path: options.path, since: options.since, exclude });
  const key = profile(cwd, scope, exclude);
  const records = await readObservations(cwd, key, scope.head);
  return { cwd, scope, records, key, exclude };
}

function readChoice(options: Learn) {
  const kinds = (["accept", "reopen", "prefer", "forget"] as const).filter(k => options[k] !== undefined);
  const [kind] = kinds;
  const value = options[kind];
  if (kinds.length > 1 || (kind && !value?.trim())) throw new Error("Choose one nonempty decision per observation.");
  const reason = redactDiagnostics(plain(options.reason ?? "").trim());
  if (kind === "prefer" || kind === "accept") {
    if (!reason || reason.length > 500) throw new Error("Supply a short --reason (1 to 500 characters).");
  } else if (options.reason !== undefined) {
    throw new Error("A reason belongs to --accept or --prefer.");
  }
  if (value) return { kind, value, reason };
}

function decision(options: Learn, current: Analysis, records: Observation[]): Decision | undefined {
  const choice = readChoice(options);
  if (!choice) return;
  const { kind, reason, value } = choice;
  if (kind === "prefer" || kind === "forget") {
    const path = value.replace(/^\.\//, "");
    if (kind === "forget") return { kind, path };
    const digest = current.digests.get(path);
    if (!digest) throw new Error("Choose a scanned repository-relative file as the preferred implementation.");
    return { kind, path, digest, reason };
  }
  const issue = current.signals.find(item => item.id === value);
  if (!issue) throw new Error("Unknown or stale issue ID. Check driftlock backlog.");
  if (issue.severity === "high") throw new Error("High-severity findings cannot be accepted as exceptions.");
  if (kind === "accept") return { kind, id: value, reason };
  if (!disposition(issue, current, knowledge(records)).accepted) throw new Error("Only an active exception can be reopened.");
  return { kind, id: value };
}

export async function runLearnCommand(options: Learn) {
  const { cwd, scope, records, key, exclude } = await context(options);
  if (!scope.head) throw new Error("Learning requires an existing commit.");
  await assertCleanWorkingTree(cwd);
  const current = await pinned(cwd, scope, exclude, scope.head);
  const observed = snapshot(key, scope.head, current);
  observed.decision = decision(options, current, records);
  if ((await git(cwd, ["rev-parse", "HEAD"])).trim() !== scope.head) throw new Error("HEAD changed during observation.");
  await remember(cwd, observed);
  const result = {
    commit: scope.head, files: current.digests.size, findings: current.signals.length, complete: observed.complete,
    decision: observed.decision?.kind, preferred: preferences(knowledge([...records, observed]), current),
  };
  if (options.format === "json") console.log(JSON.stringify(result, null, 2));
  else console.log(`Remembered ${scope.head.slice(0, 10)}  ·  ${result.files} files  ·  ${result.findings} findings` +
    (result.complete ? "" : "  ·  partial coverage") + (result.decision ? "  ·  " + result.decision : ""));
}

type BacklogOptions = View & { limit: number; status?: string; vertical?: string; issue?: string };

function selectIssues(entries: ReturnType<typeof backlog>, options: BacklogOptions) {
  const { issue, vertical, status = issue ? "all" : "open" } = options;
  const items = issue === undefined ? entries : entries.filter(item => item.id === issue);
  if (issue !== undefined && !items.length) throw new Error("Unknown issue ID. Check the selected paths and exclusions.");
  return items.filter(item =>
    (status === "all" || status === item.status || (status === "open" && item.status === "recurring")) &&
    (!vertical || item.vertical === vertical));
}

export async function runBacklogCommand(options: BacklogOptions) {
  const { cwd, scope, records } = await context(options);
  const current = analyze(await readCurrent(cwd, scope, false));
  const memory = knowledge(records);
  const selected = selectIssues(backlog(current, scope, memory), options);
  const issues = selected.slice(0, options.limit);
  const preferred = preferences(memory, current);
  if (options.format === "json") {
    console.log(JSON.stringify({
      version: 1, head: scope.head, paths: scope.paths, total: selected.length, issues, preferred,
      skipped: current.skipped,
    }, null, 2));
    return;
  }
  const lines = [`Driftlock backlog  ·  ${selected.length} matching  ·  ${issues.length} shown`];
  for (const item of issues) {
    lines.push("", `${item.id}  ${item.status}  ${item.rule}  ${item.path}:${item.line}`,
      `  ${item.vertical}  ·  auditor ${item.auditor}  ·  ${item.severity} severity  ·  ${item.confidence} confidence  ·  ${item.risk} estimated change risk`);
    if (item.related) lines.push(`  Related  ${item.related.path}:${item.related.line}`);
    if ("message" in item) {
      lines.push("  " + item.message);
      if (item.accepted) lines.push("  Accepted  " + item.accepted);
      if (item.recurrences) lines.push(`  Returned ${item.recurrences} time(s)`);
      if (item.rejectedRuns) lines.push(`  Prior attempts rejected in ${item.rejectedRuns} run(s) with the same evidence`);
    }
  }
  if (selected.length > issues.length) lines.push("", `Use --limit ${Math.min(50000, selected.length)} to see more matches.`);
  if (current.skipped.length) lines.push("Some files could not be inspected. See --format json.");
  for (const entry of preferred) lines.push(`Preferred  ${entry.path}  ·  ${entry.reason}`);
  console.log(lines.map(plain).join("\n"));
}

type Health = ReturnType<typeof health>;

function formatHealth(report: Health) {
  const { current, change, recurring } = report;
  const lines = [
    `Driftlock health  ·  ${report.head?.slice(0, 10) ?? "uncommitted"} + working tree`,
    report.base ? `Compared with ${report.base.slice(0, 10)}` : "No comparison yet. Use --since <ref> or remember a clean commit with driftlock learn.",
    `${current.findings} findings  ·  ${report.open} open  ·  ${report.accepted} accepted  ·  ${recurring.length} recurring`,
  ];
  if (change) {
    lines.push(`${change.introduced} new  ·  ${change.grew} grew  ·  ${change.resolved} resolved  ·  ${change.reduced} reduced  ·  ${change.unobserved} unverified`);
  }
  measurements(report, lines);
  activity(report, lines);
  if (report.recommended.length) lines.push("", "Review next");
  for (const item of report.recommended) lines.push(`  ${item.rule}  ${item.path}:${item.line}  [${item.id}]`);
  return lines.map(plain).join("\n");
}

function measurements({ current, before, dimensions }: Health, lines: string[]) {
  const metric = (label: string, value: number, prior?: number | null) =>
    lines.push(`  ${label.padEnd(24)} ${prior == null ? "" : prior + " → "}${value}`);
  lines.push("", "Observed in scope");
  metric("Files", current.files, before?.files);
  metric("Nonblank source lines", current.productionLines, before?.productionLines);
  for (const dim of dimensions) metric(dim.name, dim.current, dim.before);
  metric("Duplicated lines", current.duplicatedLines, before?.duplicatedLines);
  metric("Skipped files", current.skipped.length, before?.skipped.length);
}

function activity(report: Health, lines: string[]) {
  const { impact } = report;
  lines.push("", `Local history  ·  ${report.observations} observed commits in current ancestry`);
  if (impact.runs) {
    lines.push(`  ${impact.runs} runs  ·  ${impact.commits} commits  ·  ${impact.calls} calls  ·  ${impact.tokens} reported tokens`,
      `  ${impact.retained} improvements retained  ·  ${impact.regressed} regressed  ·  ${impact.unknown} unverified  ·  ${impact.rejections} rejected plans`);
    if (impact.tokensPerRetained !== null) lines.push(`  ${impact.tokensPerRetained} reported tokens per retained improvement`);
    if (impact.files.reverted.length) {
      lines.push(`  ${impact.files.reverted.length} files exactly match their pre-cleanup state. Check before retrying.`);
      for (const file of impact.files.reverted.slice(0, 5)) lines.push(`    ${file.path}  ·  ${file.commit.slice(0, 10)}`);
    }
  }
  if (report.hotspots.length) lines.push("", "Frequently changed files with findings");
  for (const item of report.hotspots.slice(0, 5)) lines.push(`  ${item.path}  ·  ${item.commits} commits  ·  ${item.findings} findings`);
  if (report.cochanges.length) lines.push("", "Frequently changed together");
  for (const item of report.cochanges.slice(0, 3)) lines.push(`  ${item.path} + ${item.related}  ·  ${item.commits} commits`);
}

export async function runHealthCommand(options: View & { since?: string; days?: number }) {
  const { cwd, scope, records, exclude } = await context(options);
  if (!scope.base && scope.head) {
    if (options.days) {
      scope.base = (await git(cwd, ["rev-list", "-1", "--before=" + options.days + ".days.ago", scope.head, "--"])).trim() || null;
    } else {
      const last = records.slice().reverse().find(r => r.commit !== scope.head);
      scope.base = (await readWorktreeChanges(cwd)).size ? scope.head : last?.commit ?? null;
    }
  }
  const current = analyze(await readCurrent(cwd, { ...scope, changed: new Set() }, false));
  const prior = scope.base ? await pinned(cwd, scope, exclude, scope.base) : undefined;
  const report = health(scope, current, prior, records);
  console.log(options.format === "json" ? JSON.stringify(report, null, 2) : formatHealth(report));
}
