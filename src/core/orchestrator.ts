import { promises as fs } from "fs";
import os from "node:os";
import path from "node:path";
import { evidenceBlock } from "./utils/prompt";
import { tui } from "../cli/tui";
import { assertPlanRisk, type Focus } from "./plan/plan-utils";
import { compactReview, createPlanContext, planAuditor, runPolicy } from "./plan/planner";
import { SessionMemory } from "./plan/session-memory";
import type { LeadQueue } from "./plan/leads";
import { budgetExhausted, budgetStop, remainingCalls, inAudit, TurnError, type BudgetStop } from "./utils/codex-turn";
import { withBaselineAuditor, type DriftlockConfig } from "./config-loader";
import type { GitContext } from "./git/git-manager";
import type { PlanContext } from "./types/orchestrator.types";
import { checkQualityGateDisabled } from "./quality/quality-gate";
import { createTestFailureCondenser, runStepQualityGate } from "./quality/quality-gate-runner";
import { executePlanItem, type StepRuntime } from "./step/pipeline";
import { rollbackWorkingTree } from "./git/rollback";
import { commitPlanChanges, assertCleanWorkingTree, assertChangesInScope, type ChangeScope } from "./git/git-manager";
export { ThreadAttemptTracker } from "./utils/thread-tracker";

export type AuditOptions = {
  cwd?: string;
  persist?: boolean;
  onProgress?: (round: number, auditor: string, commits: number) => void;
  rounds?: number;
  maxCommits?: number;
  maxRisk?: "low" | "medium" | "high";
  focus?: Focus;
  leads?: LeadQueue;
  reviewedPlan?: unknown;
};

export type CommittedPlanSummary = {
  auditorName: string;
  planName: string | null;
  commitMessage: string;
  actions: string[];
  commit?: string;
  tree?: string;
  checks?: string[];
  pass?: number;
};

export type AuditLoopResult = {
  exitReason: "user_exit" | "no_more_plans" | "failed" | "round_limit" | "commit_limit" | "insufficient_turns" | BudgetStop;
  failures: string[];
  committedPlans: CommittedPlanSummary[];
  notes: Map<string, string>;
  coverage: Map<string, string>;
  rounds: number;
  rejections: number;
};

// Keep partial progress available to the CLI even if a Git or baseline check throws.
export function createAuditResult(): AuditLoopResult {
  return { exitReason: "failed", failures: [], committedPlans: [], notes: new Map(), coverage: new Map(), rounds: 0, rejections: 0 };
}

export async function runAuditLoop(
  auditors: string[],
  config: DriftlockConfig,
  gitContext?: GitContext,
  options: AuditOptions = {},
  result = createAuditResult()
): Promise<AuditLoopResult> {
  const { failures, committedPlans, notes } = result;
  const finish = (reason: AuditLoopResult["exitReason"]) => {
    result.exitReason = failures.length && reason !== "user_exit" ? "failed" : reason;
    return result;
  };
  const persistent = options.persist && !("reviewedPlan" in options);
  const session = persistent ? { memory: new SessionMemory(), trees: new Set<string>() } : undefined;
  const context = await createPlanContext(config);
  committedPlans.push(...await maybeRunBaselineQualityGate(config, context, gitContext, options));
  const rounds = persistent ? Infinity : "reviewedPlan" in options ? 1 : options.rounds ?? 1;
  const commitLimit = options.maxCommits ?? Infinity;
  for (let round = 1; round <= rounds; round++) {
    const before = committedPlans.length;
    for (const name of auditors) {
      if (tui.isExitRequested()) return finish("user_exit");
      if (committedPlans.length >= commitLimit) return finish("commit_limit");
      const limit = budgetStop();
      if (limit) return finish(limit);
      // A failed auditor sits out subsequent passes. Other selected auditors
      // may still make progress, and any failure prevents publication.
      if (session && failures.includes(name)) continue;
      result.rounds = round;
      options.onProgress?.(round, name, committedPlans.length);
      tui.logLeft(`Round ${round}${persistent ? "" : "/" + rounds} · ${name}`);
      const current = options.leads ? { ...options, focus: options.leads.focus(name) } : options;
      const outcome = await inAudit(name, round, () => runSingleAuditor(name, config, context, gitContext, current, session));
      result.rejections = session?.memory.rejections ?? 0;
      if (outcome.status === "success") {
        committedPlans.push({ ...outcome.committedPlan, pass: round });
        if (outcome.skipped.length) notes.set(name, outcome.skipped.join(" · "));
        else notes.delete(name);
        if (options.leads) {
          await options.leads.refresh(options.cwd ?? process.cwd(), outcome.edits);
          options.leads.observe(name, outcome.inspected);
        }
      }
      if (options.leads) {
        for (const auditor of auditors) result.coverage.set(auditor, options.leads.summary(auditor));
      }
      if (outcome.status !== "success") {
        notes.set(name, outcome.reason);
        if (outcome.status === "deferred") return finish(budgetStop() ?? "insufficient_turns");
        if (outcome.status === "failed") {
          failures.push(name);
          if (budgetExhausted()) return finish("failed");
        }
      }
      if (tui.isExitRequested()) return finish("user_exit");
      if (session && committedPlans.length >= commitLimit) return finish("commit_limit");
    }
    if (committedPlans.length === before || (!session && failures.length)) {
      return finish(failures.length ? "failed" : "no_more_plans");
    }
  }
  return finish("round_limit");
}

function normalizeCommitSubjectPart(value: string): string {
  return value.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
}

function stripTrailingCommitPunctuation(value: string): string {
  return value.replace(/[\s:;,.!-]+$/g, "").trim();
}

function stripTrailingCommitPeriod(value: string): string {
  return value.replace(/[\s.]+$/g, "").trim();
}

function truncateCommitSubject(value: string, maxLength = 120): string {
  const normalized = normalizeCommitSubjectPart(value);
  if (normalized.length <= maxLength) return normalized;
  if (maxLength <= 3) return normalized.slice(0, maxLength);
  return `${normalized.slice(0, maxLength - 3).trimEnd()}...`;
}

function buildCommitMessage(args: {
  auditorName: string;
  planName: string | null;
  actions: string[];
}): string {
  const fallback = `[driftlock] ${args.auditorName} plan`;
  const rawPrefix = normalizeCommitSubjectPart(args.planName ?? "");
  const prefix = rawPrefix.length > 0 ? rawPrefix : fallback;

  const rawAction = normalizeCommitSubjectPart(args.actions[0] ?? "");
  const action = stripTrailingCommitPeriod(rawAction);

  let subject = prefix;

  if (action.length > 0) {
    const normalizedPrefix = normalizeCommitSubjectPart(prefix);
    const colonIndex = normalizedPrefix.indexOf(":");
    const hasSuffix =
      colonIndex >= 0 && normalizedPrefix.slice(colonIndex + 1).trim().length > 0;

    if (hasSuffix) {
      subject = normalizedPrefix;
    } else {
      const cleanPrefix = stripTrailingCommitPunctuation(normalizedPrefix);
      subject = cleanPrefix.length > 0 ? `${cleanPrefix}: ${action}` : `${fallback}: ${action}`;
    }

    const remaining = Math.max(0, args.actions.length - 1);
    if (remaining > 0) {
      subject = `${subject} (+${remaining} more)`;
    }
  }

  return truncateCommitSubject(subject);
}

class BaselineQualityGateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BaselineQualityGateError";
  }
}

type AuditorOutcome =
  | { status: "success"; committedPlan: CommittedPlanSummary; edits: string[]; inspected: string[]; skipped: string[] }
  | { status: "no-plan" | "failed" | "deferred"; reason: string; failedCheck?: string };

async function runSingleAuditor(
  auditorName: string,
  config: DriftlockConfig,
  context: PlanContext,
  gitContext?: GitContext,
  options: AuditOptions = {},
  session?: { memory: SessionMemory; trees: Set<string> }
): Promise<AuditorOutcome> {
  const policy = {
    ...options, maxRisk: options.maxRisk ?? "medium", head: gitContext?.expectedHead,
    command: options.persist ? "persist" as const : "reviewedPlan" in options ? "apply" as const : "audit" as const,
  };
  const decision = await planAuditor(auditorName, config, context, {
    ...policy, memory: session?.memory,
    onEvent: (text) => tui.logRight(text),
    onInfo: (text) => tui.logLeft(text),
  });
  if (decision.status !== "planned") {
    if (decision.inspected) options.leads?.observe(auditorName, decision.inspected);
    tui.logLeft(`[${auditorName}] ${decision.reason}`, decision.status === "noop" ? "success" : "error");
    const reason = [decision.reason, ...(decision.skipped ?? [])].join(" · ");
    return { status: decision.status === "noop" ? "no-plan" : decision.status === "blocked" ? "failed" : decision.status, reason };
  }
  const parsedPlan = decision.plan;
  const remainingSteps = parsedPlan.plan.reduce((sum, item) => sum + item.steps.length, 0);
  const compact = compactReview(config, auditorName, parsedPlan);
  const required = remainingSteps * (compact ? 2 : 3);
  if (budgetExhausted() || remainingCalls() < required) {
    const reason = `Deferred ${parsedPlan.name}. Editing and verification require at least ${required} more calls.`;
    tui.logLeft(reason, "warn");
    return { status: "deferred", reason };
  }
  const reject = (reason: string, failedCheck?: string): AuditorOutcome => {
    if (!budgetExhausted()) session?.memory.record(parsedPlan, "rejected", reason, undefined, auditorName);
    return { status: "failed", reason, failedCheck };
  };
  tui.logLeft(`[${auditorName}] ${parsedPlan.name}\n${JSON.stringify(parsedPlan.plan, null, 2)}`, "success");
  try {
    assertPlanRisk(parsedPlan, options.maxRisk);
  } catch (error) {
    tui.logLeft(`[${auditorName}] ${error}`, "error");
    return reject(String(error));
  }
  const scope: ChangeScope = {
    allowedPaths: parsedPlan.plan.flatMap(item => item.filesInvolved ?? []),
    excludePaths: config.exclude,
    seenTrees: session?.trees,
    gitContext,
  };
  const cwd = options.cwd ?? process.cwd();
  await assertCleanWorkingTree(cwd, gitContext);
  const planName = parsedPlan.name;
  const actions = parsedPlan.plan.map(item => item.action);
  const artifacts = await fs.mkdtemp(path.join(os.tmpdir(), "driftlock-qg-"));
  const runtime: StepRuntime = {
    auditorName, config, scope, cwd,
    context: { ...context, coreContext: [context.coreContext,
      runPolicy(auditorName, config, policy)].join("\n") },
    remainingSteps, compact, previousSteps: [],
    additionalDirectories: [artifacts],
    onCondenseTestFailure: createTestFailureCondenser(artifacts),
  };
  let committing = false;
  try {
    for (const item of parsedPlan.plan) {
      if (!await executePlanItem(item, runtime)) {
        throw new Error(runtime.failure || "Required plan step did not pass.");
      }
    }
    if (!scope.approvedTree || runtime.remainingSteps !== 0) throw new Error("Missing final candidate approval.");
    const commitMessage = buildCommitMessage({ auditorName, planName, actions });
    committing = true;
    const committed = await commitPlanChanges(commitMessage, runtime.cwd, scope);
    if (committed !== true) {
      const reason = committed === "repeated" ? "Would recreate an earlier tree in this session." : "No changes to commit.";
      if (committed === "repeated") await safeRollback(runtime.cwd, auditorName, scope);
      session?.memory.record(parsedPlan, "rejected", reason, undefined, auditorName);
      tui.logLeft(`[${auditorName}] ${reason}`, "warn");
      return { status: "no-plan", reason };
    }
    tui.logLeft(`[${auditorName}] plan committed: ${commitMessage}`, "success");

    const edits = scope.approvedFiles ?? [];
    session?.memory.record(parsedPlan, "committed", undefined, edits, auditorName);
    const checks: string[] = (["build", "lint", "test"] as const).filter(name => config.qualityGate[name].enabled);
    if (config.qualityGate.step) checks.unshift("step");
    const committedPlan = {
      auditorName, planName, commitMessage, actions, commit: gitContext?.expectedHead, tree: scope.approvedTree, checks,
    };
    return { status: "success", committedPlan, edits, inspected: parsedPlan.inspected, skipped: parsedPlan.skipped };
  } catch (error) {
    // Once commit starts a hook may already have changed HEAD. Keep that
    // branch for inspection and never attempt to reset an unknown commit.
    if (committing) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    if (error instanceof TurnError && error.kind === "denied" && !runtime.previousSteps.length &&
        (await assertChangesInScope(cwd, scope)).size === 0) {
      return { status: "deferred", reason };
    }
    try {
      await safeRollback(runtime.cwd, auditorName, scope);
    } catch (rollback) {
      throw new Error(`${reason}. Scoped rollback refused: ${rollback}`);
    }
    const detail = `Rolled back ${planName} — ${reason}`;
    return error instanceof TurnError ? { status: "failed", reason: detail } : reject(detail, runtime.failedCheck);
  } finally {
    await fs.rm(artifacts, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function safeRollback(cwd: string, auditorName: string, scope: ChangeScope): Promise<void> {
  const spinner = tui
    .logLeft(`[${auditorName}] rolling back plan changes.`, "warn")
    .withSpinner("dots");

  try {
    await rollbackWorkingTree(cwd, scope);
    spinner.success(`[${auditorName}] rolled back plan changes.`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    spinner.failure(`[${auditorName}] rollback failed: ${message}`);
    throw error;
  }
}

function buildBaselineCoreContext(
  baseCoreContext: string | null,
  baselineFailures: string,
  config: DriftlockConfig
): string {
  return [
    baseCoreContext?.trim(),
    "BASELINE_CONTEXT:",
    evidenceBlock("repo_description", process.cwd()),
    evidenceBlock("baseline_failures", baselineFailures),
    evidenceBlock("enabled_checks", (["build", "lint", "test"] as const).filter(name => config.qualityGate[name].enabled)),
  ]
    .filter(Boolean)
    .join("\n\n");
}

async function maybeRunBaselineQualityGate(
  config: DriftlockConfig,
  context: PlanContext,
  gitContext?: GitContext,
  options: AuditOptions = {}
): Promise<CommittedPlanSummary[]> {
  if (!config.runBaselineQualityGate) return [];

  const cwd = options.cwd ?? process.cwd();
  const gateDisabled = checkQualityGateDisabled(config.qualityGate);

  if (gateDisabled) {
    tui.logLeft("Baseline quality gate skipped (all quality stages disabled).", "warn");
    return [];
  }

  const baseLineGateSpinner = tui
    .logLeft(
      "Running the quality gate to make sure we have a clean base to work on.",
      "accent"
    )
    .withSpinner("dots");

  const baselineGate = await runStepQualityGate({
    auditorName: "baseline",
    stepLabel: "baseline quality gate (build/lint/test before auditors)",
    config,
    cwd,
    maxAttempts: config.maxValidationRetries || 1,
  });

  if (baselineGate.passed) {
    await assertCleanWorkingTree(cwd, gitContext);
    baseLineGateSpinner.success("Baseline quality gate passed (build/lint/test all green).");
    return [];
  }

  const originalFailure = baselineGate.additionalContext || "build/lint/test did not pass";
  let baselineFailures = originalFailure;
  baseLineGateSpinner.failure(`Baseline quality gate failed: ${baselineFailures}`);

  const baselineSanitazor = config.baselines?.quality;
  if (baselineGate.infrastructure || !baselineSanitazor?.enabled || options.persist || "reviewedPlan" in options || options.focus) {
    throw new BaselineQualityGateError(`Baseline quality gate failed: ${baselineFailures}`);
  }

  const attemptsCap =
    typeof baselineSanitazor.maxAttempts === "number" && baselineSanitazor.maxAttempts > 0
      ? baselineSanitazor.maxAttempts
      : null;

  tui.logLeft(
    `[baseline] attempting baseline repair${
      attemptsCap ? ` (max attempts: ${attemptsCap})` : " (no max attempts)"
    }.`,
    "warn"
  );

  const baselineAuditorName = "baseline";
  const baselineConfig = withBaselineAuditor(config, baselineSanitazor);

  const committed: CommittedPlanSummary[] = [];

  let attempt = 1;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    if (tui.isExitRequested() || budgetExhausted() || (attemptsCap !== null && attempt > attemptsCap)) {
      break;
    }

    tui.logLeft(
      `[baseline] baseline repair attempt ${attempt}${attemptsCap ? `/${attemptsCap}` : ""}`,
      "warn"
    );

    const baselineContext: PlanContext = {
      ...context,
      coreContext: buildBaselineCoreContext(context.coreContext ?? null, baselineFailures, config),
    };

    const outcome = await inAudit(baselineAuditorName, attempt, () => runSingleAuditor(
      baselineAuditorName,
      baselineConfig,
      baselineContext,
      gitContext,
      options
    ));

    if (outcome.status === "success") {
      committed.push(outcome.committedPlan);
      await options.leads?.refresh(cwd, outcome.edits);
      tui.logLeft("[baseline] baseline repair completed.", "success");
      return committed;
    }

    // The failed candidate is gone. Running checks again on the original
    // checkout could mask a provider outage behind a flaky green result.
    if (!outcome.failedCheck) {
      throw new BaselineQualityGateError(`Baseline repair stopped: ${outcome.reason}`);
    }
    baselineFailures = `${originalFailure}\nPrevious attempt rolled back after: ${outcome.failedCheck}`;
    attempt += 1;
  }

  throw new BaselineQualityGateError(`Baseline quality gate failed: ${baselineFailures}`);
}
