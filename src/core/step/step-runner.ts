import { assertPathsInScope } from "../git/git-manager";
import { captureCandidate } from "../git/candidate";
import { progress } from "../utils/progress";
import { executePlanStep } from "./execute-plan-step";
import { captureWorktreeSnapshot, diffWorktreeSnapshots } from "../git/worktree";
import type { ExecuteStepPhaseArgs, StepPhaseResult } from "../types/orchestrator.types";
import { evidenceBlock, relativePaths } from "../utils/prompt";

export async function executeStepPhase(args: ExecuteStepPhaseArgs): Promise<StepPhaseResult> {
  const { auditorName, workingDirectory, stepText, mode, tracker, excludePaths, allowedPaths } = args;
  const abort = (reason: string): StepPhaseResult => {
    progress.log(`[${auditorName}] ${reason}`, "error");
    return { kind: "abort", reason };
  };
  if (!tracker.recordAttempt()) return abort("Step attempt limit reached.");
  const before = await captureWorktreeSnapshot(workingDirectory);
  if (!before) return abort("Cannot verify Git status before execution.");

  const events = {
    onEvent: (text: string) => progress.detail(text),
    onInfo: (text: string) => progress.log(text),
  };
  const { result, thread, error } = await executePlanStep({
    ...args, ...events,
    stepText: evidenceBlock("task", {
      step: stepText, previousSteps: args.previousSteps?.length ? args.previousSteps : undefined,
      failure: args.additionalContext || undefined,
    }),
  });
  if (!result) return abort(error ?? "Executor returned no result.");
  const after = await captureWorktreeSnapshot(workingDirectory);
  if (!after) return abort("Cannot verify Git status after execution.");
  const changed = diffWorktreeSnapshots(before, after);
  try {
    assertPathsInScope(workingDirectory, [...changed, ...result.filesWritten], { allowedPaths, excludePaths });
  } catch (error) {
    return abort(String(error));
  }
  if (result.outcome === "failed" || result.outcome === "blocked") {
    const needed = result.requiredPaths.length ? ` Required paths: ${result.requiredPaths.join(", ")}` : "";
    return abort(`Executor ${result.outcome}: ${result.summary}${needed}`);
  }
  if (result.requiredPaths.length) return abort("The executor requested an unapproved scope expansion.");
  if (!result.summary.trim() || !result.evidence.some(entry => entry.trim())) {
    return abort("A successful step requires a summary and concrete evidence.");
  }
  const reported = [...new Set(relativePaths(workingDirectory, result.filesWritten))].sort();
  if (JSON.stringify(reported) !== JSON.stringify(changed)) {
    return abort("The executor's file report does not match the actual changes.");
  }
  if (result.outcome === "already_satisfied") {
    if (mode !== "apply" || changed.length) {
      return abort("An already satisfied step requires independent evidence and no edits.");
    }
  } else if (result.outcome !== "changed" || !changed.length) {
    return abort("The executor did not make the required changes.");
  }

  // Optional formatting happens before either reviewer sees the candidate.
  if (args.normalize && changed.length) {
    await args.normalize(changed);
    const normalized = await captureWorktreeSnapshot(workingDirectory);
    if (!normalized) return abort("Cannot verify formatting changes.");
    assertPathsInScope(workingDirectory, diffWorktreeSnapshots(after, normalized), { allowedPaths: changed, excludePaths });
  }
  const candidate = await captureCandidate(workingDirectory, args.scope);
  if (result.outcome === "already_satisfied" &&
      (args.scope.approvedTree ? candidate.tree !== args.scope.approvedTree : candidate.diff)) {
    return abort("An already satisfied step cannot introduce any new Git changes.");
  }
  if (result.outcome === "changed" && (!candidate.diff || candidate.tree === args.scope.approvedTree)) {
    return abort("No net change remains for this step after formatting.");
  }
  return { kind: "proceed", execution: result, candidate, thread };
}
