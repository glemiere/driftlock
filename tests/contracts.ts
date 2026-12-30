import type { ParsedPlan } from "../src/core/types/orchestrator.types";
import type { ExecutePlanStepResult } from "../src/core/step/execute-plan-step";
import type { ReviewResult } from "../src/core/utils/reviewer";

export function proposal(file: string, action: string): ParsedPlan {
  return {
    name: action, disposition: "propose", reason: "Restore the documented behavior",
    inspected: [file], skipped: [],
    plan: [{
      action, why: "Preserve checks", category: "quality", risk: "LOW", severity: "MINOR",
      filesInvolved: [file], steps: [action + " in " + file], acceptance: ["The existing checks pass"],
      supportiveEvidence: [{ path: file, startLine: 1, endLine: 1, symbol: "top level", observation: action }],
    }],
  };
}

export function clean(file: string): ParsedPlan {
  return {
    name: "Done", disposition: "clean", plan: [], inspected: [file], skipped: [],
    reason: file + " already uses the documented checks without suppression.",
  };
}

export const approved: ReviewResult = { verdict: "approved", reason: "Verified the requested behavior" };
export const changed = (...files: string[]): ExecutePlanStepResult => ({
  mode: "apply", outcome: "changed", summary: "Updated code", evidence: ["Reviewed local call sites"],
  filesWritten: files, requiredPaths: [],
});
