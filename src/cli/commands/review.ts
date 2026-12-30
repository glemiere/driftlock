import { readFile } from "node:fs/promises";
import { loadConfig } from "../../core/config-loader";
import { git } from "../../core/git/git-cli";
import { readWorktreeChanges } from "../../core/git/worktree";
import {
  createPlanContext, planAuditor, selectAuditors, type PlanDecision,
} from "../../core/plan/planner";
import { readBase, resolveScope, type Scope, type ScopeOptions } from "../../core/scan/repository";
import { checkPlan, verifyEvidence, type Focus } from "../../core/plan/plan-utils";
import { LeadQueue } from "../../core/plan/leads";
import { inAudit, TurnBudget } from "../../core/utils/codex-turn";
import { closeAccount } from "../../core/utils/codex-limits";
import { checkModels } from "../../core/utils/model-check";
import { plain } from "./scan";
import { selectedAuditors, type Workflow } from "../../core/maintenance/workflows";

type ReviewOptions = {
  workflow?: Exclude<Workflow, "refactor">;
  issue?: string;
  path?: string[];
  since?: string;
  jobs: number;
  format: "text" | "json";
  maxTurns: number;
};

type ReviewResult = PlanDecision & { auditor: string };
export type ReviewReport = {
  version: 2;
  workflow?: ReviewOptions["workflow"];
  issue?: string;
  head: string | null;
  clean: boolean;
  base: string | null;
  paths: string[];
  results: ReviewResult[];
  usage: TurnBudget;
};

async function scopeFocus(scope: Scope, exclude: string[]): Promise<Focus> {
  const changedFiles = scope.base ? [...scope.changed].sort() : undefined;
  if (changedFiles && (changedFiles.length > 250 || JSON.stringify(changedFiles).length > 24000)) {
    throw new Error("Change set too large for a focused review. Narrow it with --path.");
  }
  const focus: Focus = { paths: scope.paths, changedFiles, base: scope.base ?? undefined };
  if (scope.deleted?.size) {
    // The base is a pinned commit. A deleted file can support a review without
    // becoming a path that the executor is authorized to recreate.
    const { files } = await readBase(process.cwd(), scope, exclude, true, scope.deleted);
    focus.deleted = new Map([...scope.deleted].map(name => [name, -1]));
    for (const file of files) {
      const lines = file.text.split("\n").length - Number(!file.text || file.text.endsWith("\n"));
      focus.deleted.set(file.path, lines);
    }
  }
  return focus;
}

export async function prepareFocus(options: ScopeOptions & { workflow?: Workflow; issue?: string }) {
  if (options.issue !== undefined && !options.issue.trim()) throw new Error("Choose a nonempty issue ID from driftlock backlog.");
  const scope = await resolveScope(process.cwd(), options);
  const focus = await scopeFocus(scope, options.exclude);
  if (options.workflow || options.issue) focus.request = { workflow: options.workflow, issue: options.issue };
  const empty = scope.base ? scope.changed.size === 0 : scope.files.length === 0;
  if (empty) return { scope, focus, empty };
  const leads = new LeadQueue(scope, focus, options.exclude);
  await Promise.all([leads.initialize(process.cwd()), leads.recall(process.cwd())]);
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

async function coverPriority(
  auditor: string, leads: LeadQueue | undefined, run: (batch: number) => Promise<PlanDecision>
): Promise<PlanDecision> {
  const inspected = new Set<string>();
  const reasons: string[] = [];
  for (let batch = 1; ; batch++) {
    const waiting = leads?.priorityRemaining(auditor) ?? 0;
    const result = await run(batch);
    if (result.status !== "noop" || !waiting || !leads) return result;
    leads.observe(auditor, result.inspected ?? []);
    for (const file of result.inspected ?? []) inspected.add(file);
    reasons.push(result.reason);
    const remaining = leads.priorityRemaining(auditor);
    if (!remaining) return { ...result, inspected: [...inspected], reason: reasons.join(" ") };
    if (remaining >= waiting) {
      return { status: "blocked", inspected: [...inspected], reason: `${remaining} high-priority files still uninspected.` };
    }
  }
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
  const selected = selectAuditors(config, list);
  const cleanBefore = (await readWorktreeChanges(cwd)).size === 0;
  const since = options.since ?? (options.workflow === "prevent" ? "HEAD" : undefined);
  const { scope, leads, focus, empty } = await prepareFocus({ ...options, since, exclude: config.exclude });
  const names = selectedAuditors(selected, list !== undefined, focus, leads?.order.bind(leads));
  leads?.assign(names);
  const context = await createPlanContext(config);
  const usage = new TurnBudget(options.maxTurns);
  const onInfo = (msg: string) => console.error(plain(msg));
  let results: ReviewResult[];
  try {
    if (!empty) await checkModels(usage, config, names, "review", onInfo);
    results = await usage.run(() => reviewInParallel(names, options.jobs, async auditor => {
      if (empty) return { status: "noop", reason: "No files in scope." };
      return coverPriority(auditor, leads, batch => inAudit(auditor, batch, () => planAuditor(auditor, config, context, {
        maxRisk: options.workflow === "clean" ? "low" : undefined,
        focus: leads?.focus(auditor) ?? focus, onInfo, head: scope.head, command: "review",
      })));
    }));
  } finally {
    closeAccount(usage);
  }
  const clean = !!scope.head && cleanBefore && (await readWorktreeChanges(cwd)).size === 0 &&
    (await git(cwd, ["rev-parse", "HEAD"])).trim() === scope.head;
  const report: ReviewReport = {
    version: 2, head: scope.head, clean, base: scope.base, paths: scope.paths, results, usage,
    workflow: options.workflow, issue: options.issue,
  };
  console.log(options.format === "json" ? JSON.stringify(report, null, 2) : formatReview(report));
  if (results.some(result => result.status === "failed" || result.status === "blocked" || result.status === "deferred")) process.exitCode = 1;
}

export async function readReviewReport(file: string) {
  const saved = JSON.parse(await readFile(file, "utf8")) as ReviewReport;
  if (saved?.version !== 2 || !Array.isArray(saved.results) || !Array.isArray(saved.paths) ||
    !saved.paths.every(p => typeof p === "string") ||
    (saved.base !== null && (typeof saved.base !== "string" || !/^[a-f0-9]{40,64}$/.test(saved.base)))) {
    throw new Error("Expected a version 2 Driftlock report with evidence and acceptance checks. Run driftlock review again.");
  }
  if (saved.clean !== true) throw new Error("Review was made on a dirty checkout. Review a clean commit first.");
  if ((saved.workflow !== undefined && !["prevent", "clean", "harden"].includes(saved.workflow)) ||
    (saved.issue !== undefined && (typeof saved.issue !== "string" || !saved.issue))) throw new Error("Invalid workflow or issue in review.");
  return saved;
}

export async function readReviewedPlan(file: string | ReviewReport, name: string, exclude: string[]) {
  const saved = typeof file === "string" ? await readReviewReport(file) : file;
  const { scope, focus, leads } = await prepareFocus({
    path: saved.paths, since: saved.base ?? undefined, exclude, workflow: saved.workflow, issue: saved.issue,
  });
  if (!scope.head || scope.head !== saved.head) throw new Error("Stale review. HEAD changed since this review.");
  const matching = saved.results.filter(result => result?.auditor === name);
  if (matching.length !== 1 || matching[0].status !== "planned") {
    throw new Error(`Expected exactly one approved plan for ${name}.`);
  }
  const reviewedPlan = checkPlan(matching[0].plan, focus, exclude);
  if (reviewedPlan.disposition !== "propose") throw new Error("There is no work in this plan.");
  await verifyEvidence(reviewedPlan, process.cwd());
  return { focus, reviewedPlan, head: scope.head, leads };
}
