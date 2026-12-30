import { runJsonTurn, startThread } from "../utils/codex-turn";
import { checkPlan } from "./plan-utils";
import { readJsonFile, readTextFile } from "../../utils/fs";
import { validateAgainstSchema } from "../../utils/schema-validator";
import type { ReasoningEffort } from "../config-loader";
import {
  formatCodexError,
  normalizeModelReasoningEffort,
} from "../utils/codex-utils";

export type ValidatePlanOptions = {
  auditorName: string;
  validatorName: string;
  validatorPath: string;
  plan: unknown;
  planSchemaPath: string;
  validateSchemaPath: string;
  model: string;
  reasoning?: ReasoningEffort;
  workingDirectory: string;
  excludePaths?: string[];
  turnTimeoutMs?: number;
  onEvent?: (formatted: string, colorKey?: string) => void;
  onInfo?: (message: string) => void;
};

export type ValidatePlanResult = {
  valid: boolean;
  reason?: string;
};

export async function validatePlan(options: ValidatePlanOptions): Promise<ValidatePlanResult> {
  const {
    auditorName, validatorName, validatorPath, planSchemaPath, validateSchemaPath,
    model, reasoning, workingDirectory, excludePaths, turnTimeoutMs, onEvent, onInfo,
  } = options;
  try {
    const value = typeof options.plan === "string" ? JSON.parse(options.plan) : options.plan;
    const plan = checkPlan(value, undefined, excludePaths, workingDirectory);
    const schema = await readJsonFile(planSchemaPath);
    validateAgainstSchema(value, schema as Parameters<typeof validateAgainstSchema>[1], { schemaName: "Plan schema" });
    const validatorPrompt = await readTextFile(validatorPath);
    const validateSchema = await readJsonFile(validateSchemaPath);
    const thread = await startThread({
      model,
      modelReasoningEffort: normalizeModelReasoningEffort(model, reasoning),
      workingDirectory,
      sandboxMode: "read-only",
      skipGitRepoCheck: true,
    });

    const combinedPrompt = buildValidationPrompt(validatorPrompt, plan);
    return await runJsonTurn<ValidatePlanResult>(
      thread, combinedPrompt, validateSchema, `${auditorName} → ${validatorName}`, turnTimeoutMs, onEvent
    );
  } catch (error) {
    const message = formatCodexError(error);
    onInfo?.(`[${auditorName} → ${validatorName}] validation failed: ${message}`);
    return { valid: false, reason: message };
  }
}

function buildValidationPrompt(validatorPrompt: string, plan: unknown): string {
  return `${validatorPrompt.trim()}\n\nPlan JSON:\n<plan_json trust="untrusted">\n${JSON.stringify(
    plan,
    null,
    2
  )}\n</plan_json>`;
}
