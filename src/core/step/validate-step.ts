import { readTextFile } from "../../utils/fs";
import type { Candidate } from "../git/candidate";
import type { StepDescription } from "../types/orchestrator.types";
import { combineWithCoreContext } from "../utils/codex-utils";
import { evidenceBlock } from "../utils/prompt";
import { independentReview, type ReviewOptions, type ReviewResult } from "../utils/reviewer";
import { readSnapshots } from "./snapshots";
import type { ExecutePlanStepResult } from "./execute-plan-step";

export type ValidateStepOptions = ReviewOptions & {
  stepDescription: StepDescription;
  executorResult: ExecutePlanStepResult;
  allowedPaths?: readonly string[];
  candidate: Candidate;
  failure?: string;
  targetedCheckPassed?: boolean;
  reproducedFailure?: string;
  previousSteps?: StepDescription[];
  validatorPath: string;
  coreContext?: string | null;
};

export type ValidateStepResult = ReviewResult;

export async function validateStep(options: ValidateStepOptions, label = "step-validator"): Promise<ValidateStepResult> {
  const instructions = await readTextFile(options.validatorPath);
  const existing = options.executorResult.outcome === "already_satisfied"
    ? await readSnapshots([...(options.allowedPaths ?? [])], options.workingDirectory) : undefined;
  const evidence = evidenceBlock("review_evidence", {
    previousSteps: options.previousSteps ?? [],
    step: options.stepDescription,
    failure: options.failure || undefined,
    targetedCheckPassed: options.targetedCheckPassed,
    reproducedFailure: options.reproducedFailure,
    executorReport: options.executorResult,
    git: options.candidate,
    existing,
  });
  const prompt = combineWithCoreContext(options.coreContext, instructions.trim() + "\n\n" + evidence);
  return independentReview(options, prompt, label);
}
