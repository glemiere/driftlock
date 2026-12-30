import { readFile } from "node:fs/promises";
import { loadConfig } from "../../core/config-loader";
import { git } from "../../core/git/git-cli";
import { readWorktreeChanges } from "../../core/git/worktree";
import {
  createPlanContext, planAuditor, selectAuditors, type PlanDecision,
} from "../../core/plan/planner";
import { resolveScope, type Scope, type ScopeOptions } from "../../core/scan/repository";
import { checkPlan, verifyEvidence, type Focus } from "../../core/plan/plan-utils";
import { LeadQueue } from "../../core/plan/leads";
import { inAudit, TurnBudget } from "../../core/utils/codex-turn";
import { closeAccount } from "../../core/utils/codex-limits";
import { checkModels } from "../../core/utils/model-check";
import { plain } from "./scan";

type ReviewOptions = {
  path?: string[];
  since?: string;
  jobs: number;
  format: "text" | "json";
  maxTurns: number;
};

type ReviewResult = PlanDecision & { auditor: string };
export type ReviewReport = {
  version: 2;
  head: string | null;
  clean: boolean;
  base: string | null;
  paths: string[];
  results: ReviewResult[];
  usage: TurnBudget;
};

function scopeFocus(scope: Scope): Focus {
  const changedFiles = scope.base ? [...scope.changed].sort() : undefined;
  if (changedFiles && (changedFiles.length > 250 || JSON.stringify(changedFiles).length > 24000)) {
    throw new Error("Change set too large for a focused review. Narrow it with --path.");
  }
  return { paths: scope.paths, changedFiles };
}

export async function prepareFocus(options: ScopeOptions) {
  const scope = await resolveScope(process.cwd(), options);
  const focus = scopeFocus(scope);
  const empty = scope.base ? scope.changed.size === 0 : scope.files.length === 0;
  if (empty) return { scope, focus, empty };
  const leads = new LeadQueue(scope, focus, options.exclude);
  await leads.initialize(process.cwd());
  return { scope, focus: leads.focus(""), empty, leads };
}

export async function reviewInParallel(
  names: string[], jobs: number, run: (name: string) => Promise<PlanDecision>
): Promise<ReviewResult[]> {
  let next = 0;
  const results: ReviewResult[] = [];
  async function worker() {
    while (next < names.length) {
      const index = next++;
      const auditor = names[index];
      try {
        results[index] = { auditor, ...await run(auditor) };
      } catch (error) {
        results[index] = { auditor, status: "failed", reason: error instanceof Error ? error.message : String(error) };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(names.length, jobs) }, worker));
  return results;
}

function formatReview(report: ReviewReport) {
  const usage = report.usage;
  const lines = [
    `Driftlock review  ·  ${report.head?.slice(0, 10) ?? "uncommitted"}  ·  ${usage.turns}/${usage.maxTurns} Codex turns`,
    `${usage.inputTokens} input tokens (${usage.cachedInputTokens} cached)  ·  ${usage.outputTokens} output tokens`,
  ];
  if (!report.clean) lines.push("Working tree changed or uncommitted. This review is informational only.");
  for (const result of report.results) {
    lines.push("");
    if (result.status !== "planned") {
      lines.push(`${plain(result.auditor)}  ·  ${result.status}  ·  ${plain(result.reason)}`);
      if (result.inspected?.length) lines.push(`  Inspected  ${result.inspected.map(plain).join(", ")}`);
      for (const gap of result.skipped ?? []) lines.push(`  Skipped  ${plain(gap)}`);
      continue;
    }
    lines.push(`${plain(result.auditor)}  ·  ${plain(result.plan.name)}`);
    lines.push(`  Inspected  ${result.plan.inspected.map(plain).join(", ")}`);
    for (const gap of result.plan.skipped) lines.push(`  Skipped  ${plain(gap)}`);
    for (const item of result.plan.plan) {
      lines.push(`  [${item.severity} · ${item.risk} change risk] ${plain(item.action)}`, `  ${plain(item.why)}`,
        `  Files  ${item.filesInvolved.map(plain).join(", ")}`);
      for (const e of item.supportiveEvidence) lines.push(`    • ${plain(e.path)}:${e.startLine}-${e.endLine} ${plain(e.symbol)} · ${plain(e.observation)}`);
      for (const check of item.acceptance) lines.push(`    Verify  ${plain(check)}`);
      item.steps.forEach((step, i) => lines.push(`    ${i + 1}. ${plain(step)}`));
    }
  }
  return lines.join("\n");
}

export async function runReviewCommand(list: string | undefined, options: ReviewOptions) {
  const cwd = process.cwd();
  const config = await loadConfig({ mode: "review" });
  const names = selectAuditors(config, list);
  const cleanBefore = (await readWorktreeChanges(cwd)).size === 0;
  const { scope, leads, focus, empty } = await prepareFocus({ ...options, exclude: config.exclude });
  const context = await createPlanContext(config);
  const usage = new TurnBudget(options.maxTurns);
  const onInfo = (msg: string) => console.error(plain(msg));
  let results: ReviewResult[];
  try {
    if (!empty) await checkModels(usage, config, names, "review", onInfo);
    results = await usage.run(() => reviewInParallel(names, options.jobs, async auditor => {
      if (empty) return { status: "noop", reason: "No files in scope." };
      return inAudit(auditor, 1, () => planAuditor(auditor, config, context, {
        focus: leads?.focus(auditor) ?? focus, onInfo, head: scope.head, command: "review",
      }));
    }));
  } finally {
    closeAccount(usage);
  }
  const clean = !!scope.head && cleanBefore && (await readWorktreeChanges(cwd)).size === 0 &&
    (await git(cwd, ["rev-parse", "HEAD"])).trim() === scope.head;
  const report: ReviewReport = {
    version: 2, head: scope.head, clean, base: scope.base, paths: scope.paths, results, usage,
  };
  console.log(options.format === "json" ? JSON.stringify(report, null, 2) : formatReview(report));
  if (results.some(result => result.status === "failed" || result.status === "blocked" || result.status === "deferred")) process.exitCode = 1;
}

export async function readReviewedPlan(file: string, name: string, exclude: string[]) {
  const saved = JSON.parse(await readFile(file, "utf8")) as ReviewReport;
  if (saved?.version !== 2 || !Array.isArray(saved.results) || !Array.isArray(saved.paths) ||
      !saved.paths.every(p => typeof p === "string") ||
      (saved.base !== null && (typeof saved.base !== "string" || !/^[a-f0-9]{40,64}$/.test(saved.base)))) {
    throw new Error("Expected a version 2 Driftlock report with evidence and acceptance checks. Run driftlock review again.");
  }
  if (saved.clean !== true) throw new Error("Review was made on a dirty checkout. Review a clean commit first.");
  const scope = await resolveScope(process.cwd(), { path: saved.paths, since: saved.base ?? undefined, exclude });
  if (!scope.head || scope.head !== saved.head) throw new Error("Stale review. HEAD changed since this review.");
  const matching = saved.results.filter(result => result?.auditor === name);
  if (matching.length !== 1 || matching[0].status !== "planned") {
    throw new Error(`Expected exactly one approved plan for ${name}.`);
  }
  const focus = scopeFocus(scope);
  const reviewedPlan = checkPlan(matching[0].plan, focus, exclude);
  if (reviewedPlan.disposition !== "propose") throw new Error("There is no work in this plan.");
  await verifyEvidence(reviewedPlan, process.cwd());
  return { focus, reviewedPlan, head: scope.head };
}
