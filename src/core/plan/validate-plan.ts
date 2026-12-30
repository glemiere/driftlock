import { readJsonFile, readTextFile } from "../../utils/fs";
import { validateAgainstSchema } from "../../utils/schema-validator";
import { checkPlan } from "./plan-utils";
import { evidenceBlock, relativePaths } from "../utils/prompt";
import { independentReview, type ReviewOptions, type ReviewResult } from "../utils/reviewer";

export type ValidatePlanOptions = ReviewOptions & {
  auditorName: string;
  validatorName: string;
  validatorPath: string;
  plan: unknown;
  planSchemaPath: string;
  excludePaths?: string[];
  policy?: string;
  auditorPath?: string;
};

export async function validatePlan(options: ValidatePlanOptions): Promise<ReviewResult> {
  const { auditorName, validatorName, validatorPath, planSchemaPath, workingDirectory, excludePaths } = options;
  const schema = await readJsonFile(planSchemaPath);
  let plan;
  try {
    const value = typeof options.plan === "string" ? JSON.parse(options.plan) : options.plan;
    plan = checkPlan(value, undefined, excludePaths, workingDirectory);
    validateAgainstSchema(value, schema as Parameters<typeof validateAgainstSchema>[1], { schemaName: "Plan schema" });
  } catch (error) {
    return { verdict: "rejected", reason: String(error) };
  }

  const prompt = [
    options.policy,
    await readTextFile(validatorPath),
    options.auditorPath && evidenceBlock("auditor_mandate", await readTextFile(options.auditorPath)),
    evidenceBlock("proposal", { auditorName, excluded: relativePaths(workingDirectory, excludePaths ?? []), plan }),
  ].filter(Boolean).join("\n\n");
  return independentReview(options, prompt, `${auditorName} → ${validatorName}`);
}
