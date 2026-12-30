import type { ExecutorThread } from "./execute-plan-step";
import { validateStep } from "./validate-step";
import { validateExecuteStep } from "./validate-execute-step";
import { executeStepPhase } from "./step-runner";
import { progress } from "../utils/progress";
import { budgetExhausted, remainingCalls, TurnError } from "../utils/codex-turn";
import { ThreadAttemptTracker } from "../utils/thread-tracker";
import {
  resolveExecuteStepModel, resolveExecuteStepReasoning, resolveValidatorModel, resolveValidatorReasoning,
} from "../utils/model-resolver";
import { assertCandidate } from "../git/candidate";
import type { ChangeScope } from "../git/git-manager";
import type { PlanContext, PlanItem, QualityStageContext, StepDescription, StepPhaseResult } from "../types/orchestrator.types";
import { normalizeLint, runStepQualityGate } from "../quality/quality-gate-runner";
import { evidenceBlock } from "../utils/prompt";
import type { ChangeHistory } from "../maintenance/history";
import type { Reproduction } from "../maintenance/reproduction";

export type StepRuntime = QualityStageContext & {
  auditorName: string;
  context: PlanContext;
  scope: ChangeScope;
  additionalDirectories?: string[];
  previousSteps: StepDescription[];
  remainingSteps: number;
  compact: boolean;
  history?: ChangeHistory;
  reproduction?: Reproduction;
  failure?: string;
  failedCheck?: string;
};

type Proposed = Extract<StepPhaseResult, { kind: "proceed" }>;
type Failure = { reason: string; retry: boolean };
type Step = ReturnType<typeof prepareStep>;

function prepareStep(runtime: StepRuntime, stepText: StepDescription, paths?: readonly string[]) {
  const { context, config, previousSteps, reproduction } = runtime;
  const reproducing = !!reproduction && !previousSteps.length;
  const allowedPaths = reproduction && paths ? reproduction.allowed(paths) : paths;
  const common = {
    workingDirectory: runtime.cwd, previousSteps, allowedPaths,
    coreContext: [
      context.coreContext,
      reproducing ? "Add only the failing regression test. The host runs the test and expects an assertion failure." : "",
      !reproducing && reproduction?.failure ? evidenceBlock("reproduced_failure", reproduction.failure) : "",
      "The allowed edit paths below are exhaustive for both apply and repair. Never expand them.",
      evidenceBlock("allowed_paths", allowedPaths ?? []),
    ].join("\n"),
    turnTimeoutMs: config.turnTimeoutMs,
    validateSchemaPath: context.validateStepSchemaPath,
    reserveCalls: (runtime.remainingSteps - 1) * (runtime.compact ? 2 : 3),
  };
  return { runtime, stepText, common, reproducing, targeted: !reproducing && !!config.qualityGate.step };
}

async function review(step: Step, result: Proposed, failure?: string): Promise<Failure | undefined> {
  const { runtime, common, stepText, targeted, reproducing } = step;
  const { auditorName, config } = runtime;
  const reviewers = runtime.compact && !failure ? ["step"] : ["execute-step", "step"];
  for (const role of reviewers) {
    const executorReview = role === "execute-step";
    const validate = executorReview ? validateExecuteStep : validateStep;
    const validation = await validate({
      ...common, failure, targetedCheckPassed: targeted || undefined,
      reproducedFailure: reproducing ? runtime.reproduction?.failure : undefined,
      reserveCalls: common.reserveCalls + Number(executorReview),
      stepDescription: stepText, executorResult: result.execution, candidate: result.candidate,
      validatorPath: config.validators[role].path,
      model: resolveValidatorModel(config, auditorName, role),
      reasoning: resolveValidatorReasoning(config, auditorName, role),
      onEvent: progress.detail, onInfo: progress.log,
    });
    if (validation.verdict === "insufficient_evidence") return { reason: validation.reason, retry: false };
    if (validation.verdict !== "approved") {
      const label = executorReview ? "Executor review rejected" : "Step validation failed";
      return { reason: `${label}: ${validation.reason}`, retry: true };
    }
  }
}

async function verify(step: Step, result: Proposed, failure?: string): Promise<Failure | undefined> {
  const { runtime, targeted, reproducing } = step;
  const { cwd, scope, config } = runtime;
  const final = runtime.remainingSteps === 1;
  const { base, files, tree } = result.candidate;
  if (final && files.length) await runtime.history?.inspect(cwd, base, tree);
  const verifyCandidate = () => assertCandidate(cwd, scope, tree);
  const context = { ...runtime, verifyCandidate };
  await runtime.reproduction?.check(context, result.candidate, reproducing);
  if (targeted) {
    const check = await runStepQualityGate({ ...context, targeted: true, stepLabel: "targeted check" });
    if (!check.passed) {
      const reason = check.additionalContext || "Targeted check failed.";
      if (!check.infrastructure) runtime.failedCheck = reason;
      return { reason, retry: !check.infrastructure };
    }
  }
  const rejected = await review(step, result, failure);
  if (rejected) return rejected;
  await verifyCandidate();
  // Only a reviewed reproduction may finish a step with a failing assertion.
  // The full gate always runs on the final candidate, including repairs.
  if (!reproducing && (!targeted || final)) {
    const gate = await runStepQualityGate({
      ...context, stepLabel: final ? "final pre-commit check" : result.execution.mode,
      touchedFiles: result.execution.filesWritten,
    });
    if (!gate.passed) {
      const reason = gate.additionalContext || "Quality gate failed.";
      if (!gate.infrastructure) runtime.failedCheck = reason;
      return { reason, retry: !gate.infrastructure && (!final || config.finalQualityGateRegression) };
    }
  }
  scope.approvedBase = base;
  scope.approvedTree = tree;
  scope.approvedFiles = files;
}

function execute(
  step: Step, tracker: ThreadAttemptTracker, thread: ExecutorThread | null, failure?: string
) {
  const { common, stepText, runtime } = step;
  const { config, auditorName, context, scope } = runtime;
  const mode = failure ? "fix_regression" : "apply";
  return executeStepPhase({
    ...common, auditorName, stepText, mode, tracker, thread, scope,
    model: resolveExecuteStepModel(config, auditorName, mode),
    reasoning: resolveExecuteStepReasoning(config, auditorName, mode),
    formatterPath: failure ? context.executeRegressionFormatterPath : context.executeFormatterPath,
    schemaPath: context.executeSchemaPath,
    excludePaths: config.exclude, additionalDirectories: runtime.additionalDirectories,
    additionalContext: failure ?? "",
    normalize: config.qualityGate.lintAutoFix ? files => normalizeLint(runtime, files) : undefined,
  });
}

// All writers, including repairs, must leave room for independent review
// of this candidate and every step still required by the approved plan.
export async function runStep(
  runtime: StepRuntime, stepText: StepDescription, initialFailure?: string,
  allowedPaths = runtime.scope.allowedPaths
): Promise<boolean> {
  const { auditorName, config, scope } = runtime;
  const step = prepareStep(runtime, stepText, allowedPaths);
  const tracker = new ThreadAttemptTracker(config.maxThreadLifetimeAttempts);
  let thread: ExecutorThread | null = null;
  let failure = initialFailure;
  let repairs = 0;
  function stop(reason: string) {
    runtime.failure = reason;
    progress.log(`[${auditorName}] ${reason}`, "error");
    return false;
  }
  if (budgetExhausted() && !runtime.previousSteps.length && !failure) {
    throw new TurnError("denied", "Session limit reached before editing.");
  }
  while (!tracker.isExhausted() && !budgetExhausted()) {
    const calls = runtime.compact && !failure ? 2 : 3;
    if (remainingCalls() < step.common.reserveCalls + calls) {
      return stop(`Insufficient calls to verify this ${failure ? "fix_regression" : "apply"} attempt. ${failure ?? ""}`);
    }
    if (failure) {
      if (config.maxRegressionAttempts > 0 && repairs >= config.maxRegressionAttempts) break;
      progress.log(`[${auditorName}] repair ${++repairs} · ${failure}`, "warn");
    } else if (scope.approvedTree) {
      await assertCandidate(runtime.cwd, scope, scope.approvedTree);
    }
    runtime.failedCheck = undefined;
    const result = await execute(step, tracker, thread, failure);
    if (result.kind === "abort") return stop(result.reason);
    thread = result.thread;
    const rejected = await verify(step, result, failure);
    if (!rejected) return true;
    if (!rejected.retry) return stop(rejected.reason);
    failure = rejected.reason;
  }
  return stop(`Step stopped at the attempt or Codex limit. ${failure ?? ""}`);
}

export async function executePlanItem(item: PlanItem, runtime: StepRuntime): Promise<boolean> {
  const { steps, ...details } = item;
  for (const step of steps) {
    progress.log(`[${runtime.auditorName}] starting step: ${step}`);
    const prompt = { step, ...details };
    if (!await runStep(runtime, prompt, undefined, item.filesInvolved)) return false;
    runtime.previousSteps.push(prompt);
    runtime.remainingSteps--;
  }
  return true;
}
