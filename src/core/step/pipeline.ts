import type { ExecutorThread } from "./execute-plan-step";
import { validateStep } from "./validate-step";
import { executeStepPhase } from "./step-runner";
import { tui } from "../../cli/tui";
import { budgetExhausted } from "../utils/codex-turn";
import { ThreadAttemptTracker } from "../utils/thread-tracker";
import {
  resolveExecuteStepModel, resolveExecuteStepReasoning, resolveValidatorModel, resolveValidatorReasoning,
} from "../utils/model-resolver";
import type { ChangeScope } from "../git/git-manager";
import type { PlanContext, PlanItem, QualityStageContext } from "../types/orchestrator.types";
import { runStepQualityGate } from "../quality/quality-gate-runner";

export type StepRuntime = QualityStageContext & {
  auditorName: string;
  context: PlanContext;
  scope: ChangeScope;
  additionalDirectories?: string[];
};

// Initial execution, per-step repairs and final gate repairs share one path.
// Repairs must satisfy the same scope, semantic and command checks as edits.
export async function runStep(
  runtime: StepRuntime,
  stepText: string,
  initialFailure?: string
): Promise<boolean> {
  const { auditorName, config, context, cwd, scope } = runtime;
  const tracker = new ThreadAttemptTracker(config.maxThreadLifetimeAttempts);
  let thread: ExecutorThread | null = null;
  let failure = initialFailure;
  let repairs = 0;
  const stepFiles = new Set<string>();
  const common = {
    workingDirectory: cwd,
    coreContext: context.coreContext,
    turnTimeoutMs: config.turnTimeoutMs,
    validateSchemaPath: context.validateStepSchemaPath,
  };

  while (!tracker.isExhausted() && !budgetExhausted()) {
    const mode = failure ? "fix_regression" : "apply";
    if (mode === "fix_regression") {
      if (config.maxRegressionAttempts > 0 && repairs >= config.maxRegressionAttempts) break;
      tui.logLeft(`[${auditorName}] repair ${++repairs} · ${failure}`, "warn");
    }

    const result = await executeStepPhase({
      ...common, auditorName, stepText, mode, tracker, thread, stepFiles,
      model: resolveExecuteStepModel(config, auditorName, mode),
      reasoning: resolveExecuteStepReasoning(config, auditorName, mode),
      formatterPath: mode === "apply" ? context.executeFormatterPath : context.executeRegressionFormatterPath,
      schemaPath: context.executeSchemaPath,
      excludePaths: config.exclude,
      allowedPaths: scope.allowedPaths,
      additionalDirectories: runtime.additionalDirectories,
      additionalContext: failure ?? "",
      executeStepValidatorPath: config.validators["execute-step"]?.path,
      executeStepValidatorModel: resolveValidatorModel(config, auditorName, "execute-step"),
      executeStepValidatorReasoning: resolveValidatorReasoning(config, auditorName, "execute-step"),
    });
    thread = result.thread ?? thread;
    if (result.kind === "abort") return false;
    if (result.kind === "noop") return mode === "apply";
    if (result.kind === "retry") {
      failure = result.additionalContext;
      continue;
    }

    const validation = await validateStep({
      ...common,
      stepDescription: stepText,
      executorResult: result.execution,
      codeSnapshots: result.codeSnapshots,
      validatorPath: config.validators.step.path,
      model: resolveValidatorModel(config, auditorName, "step"),
      reasoning: resolveValidatorReasoning(config, auditorName, "step"),
      onEvent: text => tui.logRight(text),
      onInfo: text => tui.logLeft(text),
    });
    if (!validation.valid) {
      failure = `Step validation failed: ${validation.reason || "unknown"}`;
      continue;
    }
    const gate = await runStepQualityGate({
      ...runtime,
      stepLabel: mode,
      touchedFiles: result.execution.filesWritten,
    });
    if (gate.passed) return true;
    failure = gate.additionalContext || "Quality gate failed.";
  }
  tui.logLeft(`[${auditorName}] step stopped at the attempt or Codex turn limit.`, "error");
  return false;
}

export async function executePlanItem(item: PlanItem, runtime: StepRuntime): Promise<boolean> {
  const { steps, ...details } = item;
  for (const step of steps) {
    tui.logLeft(`[${runtime.auditorName}] starting step: ${step}`);
    const prompt = `${step}\n\nPlanItemContext:\n${JSON.stringify(details)}`;
    if (!await runStep(runtime, prompt)) return false;
  }
  return true;
}
