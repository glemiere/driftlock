import path from "node:path";
import type { ParsedPlan } from "../types/orchestrator.types";
import { validateAgainstSchema } from "../../utils/schema-validator";
import planSchema from "../../../assets/schemas/plan.schema.json";

export type Focus = {
  paths: string[];
  changedFiles?: string[];
  hints?: unknown;
};

export function checkPlan(value: unknown, focus?: Focus, exclude: string[] = [], cwd = process.cwd()): ParsedPlan {
  validateAgainstSchema(value, planSchema, { schemaName: "Plan" });
  const parsed = value as ParsedPlan;
  if (parsed.noop !== (parsed.plan.length === 0)) {
    throw new Error("A no-op must have an empty plan. A proposal must contain at least one action.");
  }
  if (parsed.noop && !parsed.reason?.trim()) throw new Error("Missing reason for no-op.");
  for (const item of parsed.plan) {
    if (!item.filesInvolved?.length || !item.supportiveEvidence?.some(line => line.trim())) {
      throw new Error("Each action must list exact files and supporting evidence.");
    }
    if (!item.steps || item.steps.length > 5 || item.steps.some(step => !step.trim())) {
      throw new Error("Each action needs one to five concrete steps.");
    }
    for (const name of item.filesInvolved) {
      const file = name.replace(/^\.\//, "");
      if (!file || path.isAbsolute(file) || /[\\\x00-\x1f]/.test(file) ||
          file.split("/").some(segment => ["", ".", "..", ".git"].includes(segment.toLowerCase()))) {
        throw new Error(`Expected an exact repository-relative file path: ${name}`);
      }
      const absolute = path.resolve(cwd, file);
      if (exclude.some(dir => absolute === dir || absolute.startsWith(dir + path.sep))) {
        throw new Error(`Plan touches excluded paths: ${file}`);
      }
      if (focus?.paths.length && !focus.paths.some(p => p === "." || file === p || file.startsWith(p + "/"))) {
        throw new Error(`File outside selected paths: ${file}`);
      }
      if (focus?.changedFiles && !focus.changedFiles.includes(file)) {
        throw new Error(`File outside the selected change set: ${file}`);
      }
    }
  }
  return parsed;
}

export function assertPlanRisk(plan: ParsedPlan, limit: "low" | "medium" | "high" = "medium") {
  const levels = ["low", "medium", "high"];
  if (plan.plan.some(item => levels.indexOf(item.risk.toLowerCase()) > levels.indexOf(limit))) {
    throw new Error(`Plan exceeds the ${limit} risk limit.`);
  }
}
