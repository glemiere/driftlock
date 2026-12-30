import { assertPathsInScope } from "../git/git-manager";
import { tui } from "../../cli/tui";
import { executePlanStep, type ExecutePlanStepResult } from "./execute-plan-step";
import { validateExecuteStep } from "./validate-execute-step";
import { captureWorktreeSnapshot, diffWorktreeSnapshots } from "../git/worktree";
import {
  type ExecuteStepPhaseArgs,
  type StepPhaseResult,
} from "../types/orchestrator.types";
import { readSnapshots } from "./snapshots";

const NOTHING_TO_CHANGE_PHRASES = [
  "nothing to change",
  "nothing can be removed",
  "no changes made",
  "no change to apply",
  "no changes to apply",
  "no patch to apply",
  "no changes needed",
  "no change needed",
  "already lacks",
  "already removed",
  "already doesn't have",
  "already does not have",
  "already re-exported",
  "already exported",
  "already present",
  "already exists",
  "already done",
  "already satisfied",
  "no regression to fix",
  "no regression fix is necessary",
  "no regression fix necessary",
  "no regression fix is needed",
  "no regression fix needed",
  "no regression fix required",
  "no fix is necessary",
  "no fix necessary",
  "no fix required",
  "nothing to delete",
  "nothing to remove",
  "no-op",
  "noop",
];

const TEST_RUNNER_STARTUP_PHRASES = [
  "test runner failed to start",
  "failed to start plugin worker",
  "nx failed to start plugin worker",
  "failed to start worker process",
  "worker process failed to start",
  "could not start plugin worker",
];

function summaryIncludes(summary: string | undefined, phrases: string[]): boolean {
  if (!summary) return false;
  const summaryLower = summary.toLowerCase();
  return phrases.some((phrase) => summaryLower.includes(phrase));
}

function isNothingToChangeSummary(summary: string | undefined): boolean {
  return summaryIncludes(summary, NOTHING_TO_CHANGE_PHRASES);
}

function isTestRunnerStartupFailureSummary(summary: string | undefined): boolean {
  return summaryIncludes(summary, TEST_RUNNER_STARTUP_PHRASES);
}

function formatStepText(
  stepText: string,
  additionalContext: string,
  mode: "apply" | "fix_regression"
): string {
  if (!additionalContext) return stepText;
  const tagName = mode === "fix_regression" ? "failure_summary" : "quality_summary";
  const label = mode === "fix_regression" ? "Failure Summary" : "Quality Summary";
  return `${stepText}\n\n${label}:\n<${tagName} trust="untrusted">\n${additionalContext}\n</${tagName}>`;
}

function handleExecutorFailure(
  result: ExecutePlanStepResult,
  auditorName: string,
  mode: "apply" | "fix_regression"
): StepPhaseResult {
  if (isTestRunnerStartupFailureSummary(result.summary)) {
    tui.logLeft(
      `[${auditorName}] test runner failed to start. Aborting step: ${
        result.summary || "no summary"
      }`,
      "warn"
    );
    return { kind: "abort" };
  }

  tui.logLeft(
    `[${auditorName}] executor failed step (${mode}): ${result.summary || "no summary"}`,
    "error"
  );

  if (isNothingToChangeSummary(result.summary)) {
    if (mode === "apply") {
      return { kind: "noop", reason: result.summary || "no changes needed" };
    }
    return { kind: "abort" };
  }

  if (mode === "fix_regression") {
    const summaryLower = (result.summary || "").toLowerCase();
    const nonRetryablePhrases = [
      "out of scope",
      "outside scope",
      "outside the scope",
      "scope limit",
      "scope limits",
      "unrelated",
      "not enough context",
      "insufficient context",
      "without broader context",
      "needs broader context",
      "no safe",
      "no minimal fix",
      "cannot be fixed safely",
      "can't be fixed safely",
      "not allowed",
      "cannot resolve",
      "cannot modify",
      "cannot touch",
      "cannot edit",
      "unable to resolve",
      "requires changes in",
      "requires changes to",
    ];
    const nonRetryable = nonRetryablePhrases.some((phrase) =>
      summaryLower.includes(phrase)
    );
    if (nonRetryable) {
      return { kind: "abort" };
    }
  }

  return { kind: "retry", additionalContext: result.summary || "executor failed" };
}

export async function executeStepPhase(args: ExecuteStepPhaseArgs): Promise<StepPhaseResult> {
  const { auditorName, workingDirectory, stepText, mode, tracker, excludePaths, allowedPaths } = args;
  let thread = args.thread;
  const abort = (reason: string): StepPhaseResult => {
    tui.logLeft(`[${auditorName}] ${reason}`, "error");
    return { kind: "abort", thread };
  };
  if (!tracker.recordAttempt()) return abort("Step attempt limit reached.");
  const before = await captureWorktreeSnapshot(workingDirectory);
  if (!before) return abort("Cannot verify Git status before execution.");

  const events = {
    onEvent: (text: string) => tui.logRight(text),
    onInfo: (text: string) => tui.logLeft(text),
  };
  const { result, thread: usedThread } = await executePlanStep({
    ...args, ...events,
    stepText: formatStepText(stepText, args.additionalContext, mode),
  });
  thread = usedThread ?? thread;
  if (!result) return abort("Executor returned no result.");

  const after = await captureWorktreeSnapshot(workingDirectory);
  if (!after) return abort("Cannot verify Git status after execution.");
  const changed = diffWorktreeSnapshots(before, after);
  try {
    assertPathsInScope(workingDirectory, changed, { allowedPaths, excludePaths });
  } catch (error) {
    return abort(String(error));
  }
  if (!result.success) {
    if (changed.length) return abort("Executor failed after editing the worktree.");
    return { ...handleExecutorFailure(result, auditorName, mode), thread };
  }
  if (!changed.length) {
    if (isNothingToChangeSummary(result.summary)) return { kind: "noop", reason: result.summary, thread };
    return abort("Executor reported success without any file changes.");
  }

  // Keep all changes for this step visible to the validators across retries.
  const stepFiles = args.stepFiles ?? new Set<string>();
  for (const file of changed) stepFiles.add(file);
  const files = [...stepFiles];
  const execution = { ...result, filesTouched: files, filesWritten: files };
  if (args.executeStepValidatorPath && args.executeStepValidatorModel && args.validateSchemaPath) {
    const validation = await validateExecuteStep({
      ...events,
      stepDescription: stepText,
      executorResult: execution,
      validatorPath: args.executeStepValidatorPath,
      validateSchemaPath: args.validateSchemaPath,
      model: args.executeStepValidatorModel,
      reasoning: args.executeStepValidatorReasoning,
      workingDirectory,
      coreContext: args.coreContext,
      turnTimeoutMs: args.turnTimeoutMs,
    });
    if (!validation.valid) {
      const additionalContext = `Executor validation failed: ${validation.reason || "unknown"}`;
      return { kind: "retry", additionalContext, thread };
    }
  }
  const codeSnapshots = await readSnapshots(files, workingDirectory);
  return { kind: "proceed", execution, codeSnapshots, thread };
}
