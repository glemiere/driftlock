import type { ExecutorThread } from "./execute-plan-step";
import { validateStep } from "./validate-step";
import { validateExecuteStep } from "./validate-execute-step";
import { executeStepPhase } from "./step-runner";
import { tui } from "../../cli/tui";
import { budgetExhausted, remainingCalls, TurnError } from "../utils/codex-turn";
import { ThreadAttemptTracker } from "../utils/thread-tracker";
import {
  resolveExecuteStepModel, resolveExecuteStepReasoning, resolveValidatorModel, resolveValidatorReasoning,
} from "../utils/model-resolver";
import { assertCandidate } from "../git/candidate";
import type { ChangeScope } from "../git/git-manager";
import type { PlanContext, PlanItem, QualityStageContext, StepDescription } from "../types/orchestrator.types";
import { normalizeLint, runStepQualityGate } from "../quality/quality-gate-runner";
import { evidenceBlock } from "../utils/prompt";

export type StepRuntime = QualityStageContext & {
  auditorName: string;
  context: PlanContext;
  scope: ChangeScope;
  additionalDirectories?: string[];
  previousSteps: StepDescription[];
  remainingSteps: number;
  compact: boolean;
  failure?: string;
  failedCheck?: string;
};

// All writers, including repairs, must leave room for independent review
// of this candidate and every step still required by the approved plan.
export async function runStep(
  runtime: StepRuntime, stepText: StepDescription, initialFailure?: string,
  allowedPaths = runtime.scope.allowedPaths
): Promise<boolean> {
  const { auditorName, config, context, cwd, scope, previousSteps, compact, remainingSteps } = runtime;
  const tracker = new ThreadAttemptTracker(config.maxThreadLifetimeAttempts);
  let thread: ExecutorThread | null = null;
  let failure = initialFailure;
  let repairs = 0;
  const stop = (reason: string) => {
    runtime.failure = reason;
    tui.logLeft(`[${auditorName}] ${reason}`, "error");
    return false;
  };
  const common = {
    workingDirectory: cwd, previousSteps,
    coreContext: [context.coreContext,
      "The allowed edit paths below are exhaustive for both apply and repair. Never expand them.",
      evidenceBlock("allowed_paths", allowedPaths ?? []),
    ].join("\n"),
    turnTimeoutMs: config.turnTimeoutMs,
    validateSchemaPath: context.validateStepSchemaPath,
    reserveCalls: (remainingSteps - 1) * (compact ? 2 : 3),
  };

  if (budgetExhausted() && !previousSteps.length && !failure) {
    throw new TurnError("denied", "Session limit reached before editing.");
  }

  attempt: while (!tracker.isExhausted() && !budgetExhausted()) {
    const mode = failure ? "fix_regression" : "apply";
    // Retain both reviews for repairs, even in compact mode.
    const extraReview = !compact || mode === "fix_regression";
    if (remainingCalls() < common.reserveCalls + (extraReview ? 3 : 2)) {
      return stop(`Insufficient calls to verify this ${mode} attempt. ${failure ?? ""}`);
    }
    if (mode === "fix_regression") {
      if (config.maxRegressionAttempts > 0 && repairs >= config.maxRegressionAttempts) break;
      tui.logLeft(`[${auditorName}] repair ${++repairs} · ${failure}`, "warn");
    } else if (scope.approvedTree) {
      await assertCandidate(cwd, scope, scope.approvedTree);
    }
    runtime.failedCheck = undefined;
    const result = await executeStepPhase({
      ...common, auditorName, stepText, mode, tracker, thread, scope,
      model: resolveExecuteStepModel(config, auditorName, mode),
      reasoning: resolveExecuteStepReasoning(config, auditorName, mode),
      formatterPath: mode === "apply" ? context.executeFormatterPath : context.executeRegressionFormatterPath,
      schemaPath: context.executeSchemaPath,
      excludePaths: config.exclude, allowedPaths,
      additionalDirectories: runtime.additionalDirectories,
      additionalContext: failure ?? "",
      normalize: config.qualityGate.lintAutoFix ? files => normalizeLint(runtime, files) : undefined,
    });
    if (result.kind === "abort") return stop(result.reason);
    thread = result.thread;
    const verifyCandidate = () => assertCandidate(cwd, scope, result.candidate.tree);
    const targeted = !!config.qualityGate.step;
    if (targeted) {
      // Avoid spending review calls on a known broken candidate. Check that
      // the command left the exact candidate untouched, even on failure.
      const check = await runStepQualityGate({
        ...runtime, verifyCandidate, targeted: true, stepLabel: "targeted check",
      });
      if (!check.passed) {
        failure = check.additionalContext || "Targeted check failed.";
        if (check.infrastructure) return stop(failure);
        runtime.failedCheck = failure;
        continue;
      }
    }

    const reviewers = extraReview ? ["execute-step", "step"] : ["step"];
    for (const role of reviewers) {
      const executorReview = role === "execute-step";
      const review = executorReview ? validateExecuteStep : validateStep;
      const validation = await review({
        ...common, failure, allowedPaths, targetedCheckPassed: targeted || undefined,
        reserveCalls: common.reserveCalls + Number(executorReview),
        stepDescription: stepText, executorResult: result.execution, candidate: result.candidate,
        validatorPath: config.validators[role].path,
        model: resolveValidatorModel(config, auditorName, role),
        reasoning: resolveValidatorReasoning(config, auditorName, role),
        onEvent: text => tui.logRight(text),
        onInfo: text => tui.logLeft(text),
      });
      if (validation.verdict === "insufficient_evidence") return stop(validation.reason);
      if (validation.verdict !== "approved") {
        failure = `${executorReview ? "Executor review rejected" : "Step validation failed"}: ${validation.reason}`;
        continue attempt;
      }
    }

    // The last step's gate is the full pre-commit check. Intermediate
    // steps use it too when no targeted check is configured.
    await verifyCandidate();
    if (!targeted || remainingSteps === 1) {
      const gate = await runStepQualityGate({
        ...runtime, verifyCandidate,
        stepLabel: remainingSteps === 1 ? "final pre-commit check" : mode,
        touchedFiles: result.execution.filesWritten,
      });
      if (!gate.passed) {
        failure = gate.additionalContext || "Quality gate failed.";
        if (gate.infrastructure) return stop(failure);
        runtime.failedCheck = failure;
        if (remainingSteps === 1 && !config.finalQualityGateRegression) return stop(failure);
        continue;
      }
    }
    scope.approvedTree = result.candidate.tree;
    scope.approvedFiles = result.candidate.files;
    return true;
  }
  return stop(`Step stopped at the attempt or Codex limit. ${failure ?? ""}`);
}

export async function executePlanItem(item: PlanItem, runtime: StepRuntime): Promise<boolean> {
  const { steps, ...details } = item;
  for (const step of steps) {
    tui.logLeft(`[${runtime.auditorName}] starting step: ${step}`);
    const prompt = { step, ...details };
    if (!await runStep(runtime, prompt, undefined, item.filesInvolved)) return false;
    runtime.previousSteps.push(prompt);
    runtime.remainingSteps--;
  }
  return true;
}
