import { runJsonTurn, startThread } from "../utils/codex-turn";
import { readJsonFile, readTextFile } from "../../utils/fs";
import type { ReasoningEffort } from "../config-loader";
import {
  combineWithCoreContext,
  formatCodexError,
  normalizeModelReasoningEffort,
} from "../utils/codex-utils";

export type ValidateStepOptions = {
  stepDescription: string;
  executorResult: unknown;
  codeSnapshots?: Record<string, string>;
  validatorPath: string;
  validateSchemaPath: string;
  model: string;
  reasoning?: ReasoningEffort;
  workingDirectory: string;
  coreContext?: string | null;
  turnTimeoutMs?: number;
  onEvent?: (formatted: string, colorKey?: string) => void;
  onInfo?: (message: string) => void;
};

export type ValidateStepResult = {
  valid: boolean;
  reason?: string;
};

export async function validateStep(options: ValidateStepOptions, label = "step-validator"): Promise<ValidateStepResult> {
  const {
    stepDescription,
    executorResult,
    codeSnapshots = {},
    validatorPath,
    validateSchemaPath,
    model,
    reasoning,
    workingDirectory,
    coreContext,
    turnTimeoutMs,
    onEvent,
    onInfo,
  } = options;

  try {
    const validatorPrompt = await readTextFile(validatorPath);
    const validateSchema = (await readJsonFile(validateSchemaPath)) as unknown;
    const thread = await startThread({
      model,
      modelReasoningEffort: normalizeModelReasoningEffort(model, reasoning),
      workingDirectory,
      sandboxMode: "read-only",
      skipGitRepoCheck: true,
    });

    const combinedPrompt = combineWithCoreContext(
      coreContext ?? null,
      buildValidationPrompt({
        validatorPrompt,
        stepDescription,
        executorResult,
        codeSnapshots,
      })
    );

    return await runJsonTurn<ValidateStepResult>(
      thread, combinedPrompt, validateSchema, label, turnTimeoutMs, onEvent
    );
  } catch (error) {
    const message = formatCodexError(error);
    onInfo?.(`[${label}] validation failed: ${message}`);
    return { valid: false, reason: message };
  }
}

function buildValidationPrompt(context: {
  validatorPrompt: string;
  stepDescription: string;
  executorResult: unknown;
  codeSnapshots: Record<string, string>;
}): string {
  const { validatorPrompt, stepDescription, executorResult, codeSnapshots } = context;
  const snapshotText = Object.entries(codeSnapshots)
    .map(([file, content]) => `FILE: ${file}\n${content}`)
    .join("\n\n");

  return `${validatorPrompt.trim()}\n\nStep Description:\n<step_description trust="untrusted">\n${stepDescription}\n</step_description>\n\nExecutor Result JSON:\n<executor_result_json trust="untrusted">\n${JSON.stringify(
    executorResult,
    null,
    2
  )}\n</executor_result_json>\n\nCode Snapshots:\n<code_snapshots trust="untrusted">\n${
    snapshotText || "<none>"
  }\n</code_snapshots>`;
}
