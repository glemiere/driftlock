import { promises as fs } from "fs";
import os from "node:os";
import path from "node:path";
import { tui } from "../cli/tui";
import { assertPlanRisk, type Focus } from "./plan/plan-utils";
import { createPlanContext, planAuditor } from "./plan/planner";
import { SessionMemory } from "./plan/session-memory";
import { budgetExhausted, budgetStop, type BudgetStop } from "./utils/codex-turn";
import type { DriftlockConfig } from "./config-loader";
import type { GitContext } from "./git/git-manager";
import type { PlanContext } from "./types/orchestrator.types";
import { checkQualityGateDisabled } from "./quality/quality-gate";
import { createTestFailureCondenser, runStepQualityGate } from "./quality/quality-gate-runner";
import { executePlanItem, runStep, type StepRuntime } from "./step/pipeline";
import { rollbackWorkingTree } from "./git/rollback";
import { commitPlanChanges, assertCleanWorkingTree, type ChangeScope } from "./git/git-manager";
export { ThreadAttemptTracker } from "./utils/thread-tracker";

export type AuditOptions = {
  persist?: boolean;
  onProgress?: (round: number, auditor: string, commits: number) => void;
  rounds?: number;
  maxCommits?: number;
  maxRisk?: "low" | "medium" | "high";
  focus?: Focus;
  reviewedPlan?: unknown;
};

export type CommittedPlanSummary = {
  auditorName: string;
  planName: string | null;
  commitMessage: string;
  actions: string[];
  commit?: string;
};

export type AuditLoopResult = {
  exitReason: "user_exit" | "no_more_plans" | "failed" | "round_limit" | "commit_limit" | BudgetStop;
  failures: string[];
  committedPlans: CommittedPlanSummary[];
  notes: Map<string, string>;
  rounds: number;
  rejections: number;
};

// Keep partial progress available to the CLI even if a Git or baseline check throws.
export function createAuditResult(): AuditLoopResult {
  return { exitReason: "failed", failures: [], committedPlans: [], notes: new Map(), rounds: 0, rejections: 0 };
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
    result.exitReason = reason;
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
      const outcome = await runSingleAuditor(name, config, context, gitContext, options, session);
      result.rejections = session?.memory.rejections ?? 0;
      if (outcome.status === "success") {
        committedPlans.push(outcome.committedPlan);
        notes.delete(name);
      } else {
        notes.set(name, outcome.reason);
        if (outcome.status === "failed") {
          const stop = budgetStop();
          if (session && stop) {
            if (outcome.unfinished) failures.push(name);
            return finish(stop);
          }
          failures.push(name);
        }
      }
      if (tui.isExitRequested()) return finish("user_exit");
      if (session && committedPlans.length >= commitLimit) return finish("commit_limit");
    }
    if (committedPlans.length === before || (!session && failures.length)) {
      return finish(failures.length ? "failed" : "no_more_plans");
    }
    // Static scan locations may be stale after the first pass. Keep the
    // original path boundaries but have the next planners inspect current code.
    if (session && options.focus?.hints) options = { ...options, focus: { ...options.focus, hints: undefined } };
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
  | { status: "success"; committedPlan: CommittedPlanSummary }
  | { status: "no-plan" | "failed"; reason: string; unfinished?: boolean };

async function runSingleAuditor(
  auditorName: string,
  config: DriftlockConfig,
  context: PlanContext,
  gitContext?: GitContext,
  options: AuditOptions = {},
  session?: { memory: SessionMemory; trees: Set<string> }
): Promise<AuditorOutcome> {
  const decision = await planAuditor(auditorName, config, context, {
    ...options, memory: session?.memory,
    onEvent: (text) => tui.logRight(text),
    onInfo: (text) => tui.logLeft(text),
  });
  if (decision.status !== "planned") {
    tui.logLeft(`[${auditorName}] ${decision.reason}`, decision.status === "noop" ? "success" : "error");
    return { status: decision.status === "noop" ? "no-plan" : "failed", reason: decision.reason };
  }
  const parsedPlan = decision.plan;
  if (session && budgetExhausted()) {
    return { status: "failed", reason: `Session limit reached before starting ${parsedPlan.name}.` };
  }
  const reject = (reason: string): AuditorOutcome => {
    if (!budgetExhausted()) session?.memory.record(parsedPlan, "rejected", reason);
    return { status: "failed", reason, unfinished: true };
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
  await assertCleanWorkingTree(process.cwd(), gitContext);
  const planName = parsedPlan.name;
  const actions = parsedPlan.plan.map(item => item.action);
  const artifacts = await fs.mkdtemp(path.join(os.tmpdir(), "driftlock-qg-"));
  const runtime: StepRuntime = {
    auditorName, config, scope, cwd: process.cwd(),
    context: {
      ...context,
      coreContext: `${context.coreContext}\nOnly edit these files, including during regression repair: ${JSON.stringify(scope.allowedPaths)}`,
    },
    additionalDirectories: [artifacts],
    onCondenseTestFailure: createTestFailureCondenser(artifacts),
  };
  try {
    for (const item of parsedPlan.plan) {
      if (!await executePlanItem(item, runtime)) {
        await safeRollback(runtime.cwd, auditorName, scope);
        return reject(`Rolled back unfinished plan — ${planName}`);
      }
    }

    if (!checkQualityGateDisabled(config.qualityGate)) {
      const gate = await runStepQualityGate({ ...runtime, stepLabel: "final pre-commit check" });
      if (!gate.passed) {
        const prompt = `Repair the failing checks while preserving this plan:\n${JSON.stringify(parsedPlan)}`;
        const recovered = config.finalQualityGateRegression &&
          await runStep(runtime, prompt, gate.additionalContext || "Final check failed.");
        if (!recovered) {
          await safeRollback(runtime.cwd, auditorName, scope);
          return reject(`Final checks failed, rolled back — ${planName}`);
        }
      }
    }

    const commitMessage = buildCommitMessage({ auditorName, planName, actions });
    const committed = await commitPlanChanges(commitMessage, runtime.cwd, scope);
    if (committed !== true) {
      const reason = committed === "repeated" ? "Would recreate an earlier tree in this session." : "No changes to commit.";
      if (committed === "repeated") await safeRollback(runtime.cwd, auditorName, scope);
      session?.memory.record(parsedPlan, "rejected", reason);
      tui.logLeft(`[${auditorName}] ${reason}`, "warn");
      return { status: "no-plan", reason };
    }
    tui.logLeft(`[${auditorName}] plan committed: ${commitMessage}`, "success");

    session?.memory.record(parsedPlan, "committed");
    const committedPlan = { auditorName, planName, commitMessage, actions, commit: gitContext?.expectedHead };
    return { status: "success", committedPlan };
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
  const payload = JSON.stringify(
    {
      exclude: config.exclude,
      qualityGate: config.qualityGate,
      runBaselineQualityGate: config.runBaselineQualityGate,
    },
    null,
    2
  );

  return [
    baseCoreContext?.trim(),
    "BASELINE_CONTEXT:",
    `<repo_description trust="untrusted">\nRepository root: ${process.cwd()}\n</repo_description>`,
    `<baseline_failures trust="untrusted">\n${baselineFailures}\n</baseline_failures>`,
    `<config trust="untrusted">\n${payload}\n</config>`,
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

  const cwd = process.cwd();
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
    baseLineGateSpinner.success("Baseline quality gate passed (build/lint/test all green).");
    return [];
  }

  let baselineFailures =
    baselineGate.additionalContext || "build/lint/test did not pass";
  baseLineGateSpinner.failure(`Baseline quality gate failed: ${baselineFailures}`);

  const baselineSanitazor = config.baselines?.quality;
  if (!baselineSanitazor?.enabled || options.persist || "reviewedPlan" in options || options.focus) {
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
  const baselineConfig: DriftlockConfig = {
    ...config,
    auditors: {
      ...config.auditors,
      [baselineAuditorName]: {
        enabled: true,
        path: baselineSanitazor.path,
        validators: ["plan"],
        model: baselineSanitazor.model,
        reasoning: baselineSanitazor.reasoning,
      },
    },
  };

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

    const outcome = await runSingleAuditor(
      baselineAuditorName,
      baselineConfig,
      baselineContext,
      gitContext,
      options
    );

    if (outcome.status === "success") {
      if (outcome.committedPlan) committed.push(outcome.committedPlan);
      tui.logLeft("[baseline] baseline repair completed.", "success");
      return committed;
    }

    const retryGate = await runStepQualityGate({
      auditorName: "baseline",
      stepLabel: "baseline quality gate (post-repair check)",
      config,
      cwd,
      maxAttempts: config.maxValidationRetries || 1,
    });

    if (retryGate.passed) {
      tui.logLeft("[baseline] baseline quality gate passed after retry.", "success");
      return committed;
    }

    baselineFailures = retryGate.additionalContext || baselineFailures;
    attempt += 1;
  }

  throw new BaselineQualityGateError(`Baseline quality gate failed: ${baselineFailures}`);
}
