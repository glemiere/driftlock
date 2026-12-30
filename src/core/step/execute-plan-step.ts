import { runJsonTurn, startThread, TurnError } from "../utils/codex-turn";
import { evidenceBlock, relativePaths } from "../utils/prompt";
import { assertPathsInScope } from "../git/git-manager";
import { validateAgainstSchema } from "../../utils/schema-validator";
import executorSchema from "../../../assets/schemas/execute-step.schema.json";
import { readJsonFile, readTextFile } from "../../utils/fs";
import type { ReasoningEffort } from "../config-loader";
import {
  combinePrompts,
  combineWithCoreContext,
  formatCodexError,
} from "../utils/codex-utils";

type StepMode = "apply" | "fix_regression";
export type ExecutorThread = {
  runStreamed: RunStreamed;
  driftlock?: { model: string; reasoning?: ReasoningEffort };
};

export type ExecutePlanStepOptions = {
  stepText: string;
  mode: StepMode;
  model: string;
  reasoning?: ReasoningEffort;
  workingDirectory: string;
  additionalDirectories?: string[];
  formatterPath: string;
  schemaPath: string;
  coreContext?: string | null;
  excludePaths?: string[];
  turnTimeoutMs?: number;
  onEvent?: (formatted: string, colorKey?: string) => void;
  onInfo?: (message: string) => void;
  thread?: ExecutorThread | null;
};

export type ExecutePlanStepResult = {
  outcome: "changed" | "already_satisfied" | "blocked" | "failed";
  summary: string;
  evidence: string[];
  filesWritten: string[];
  requiredPaths: string[];
  mode: StepMode;
};

type RunStreamed = typeof import("@openai/codex-sdk").Thread.prototype.runStreamed;

export async function executePlanStep(
  options: ExecutePlanStepOptions
): Promise<{
  result: ExecutePlanStepResult | undefined;
  error?: string;
  thread: ExecutorThread | null;
}> {
  const {
    stepText,
    mode,
    model,
    reasoning,
    workingDirectory,
    additionalDirectories,
    formatterPath,
    schemaPath,
    excludePaths = [],
    coreContext,
    turnTimeoutMs,
    onEvent,
    onInfo,
    thread: providedThread,
  } = options;

  const formatter = await readTextFile(formatterPath);
  const outputSchema = (await readJsonFile(schemaPath)) as unknown;
  const basePrompt = combinePrompts(
    formatter,
    buildStepPrompt(stepText, mode, excludePaths, workingDirectory)
  );
  const combinedPrompt = combineWithCoreContext(coreContext ?? null, basePrompt);


  onInfo?.(
    `[execute-step] running executor in mode="${mode}" with model: ${model}${
      reasoning ? ` (reasoning: ${reasoning})` : ""
    }`
  );

  let parsed: ExecutePlanStepResult | undefined;

  let thread: ExecutorThread | null = providedThread ?? null;

  try {
    const shouldStartNewThread =
      !thread ||
      thread.driftlock?.model !== model ||
      thread.driftlock?.reasoning !== reasoning;

    if (shouldStartNewThread) {
      thread = await startThread({
        model,
        modelReasoningEffort: reasoning,
        workingDirectory,
        additionalDirectories: (additionalDirectories ?? []).filter(Boolean),
        sandboxMode: "workspace-write",
        skipGitRepoCheck: true,
      }) as unknown as ExecutorThread;
      thread.driftlock = { model, reasoning };
    }

    if (!thread) {
      throw new Error("Failed to start Codex thread.");
    }

    parsed = await runJsonTurn<ExecutePlanStepResult>(
      thread, combinedPrompt, outputSchema, `execute-step:${mode}`, turnTimeoutMs, onEvent
    );
    validateAgainstSchema(parsed, executorSchema, { schemaName: "Executor" });
    if (parsed.mode !== mode) throw new Error("Executor returned the wrong mode.");
  } catch (error) {
    const message = formatCodexError(error);
    onInfo?.(`[execute-step] Codex error: ${message}`);
    if (error instanceof TurnError) throw error;
    return { result: undefined, error: message, thread };
  }

  assertPathsInScope(workingDirectory, parsed.filesWritten, { excludePaths });
  return { result: parsed, thread };
}

function buildStepPrompt(
  stepText: string,
  mode: StepMode,
  excludePaths: string[],
  workingDirectory: string
): string {
  return [
    `MODE: ${mode}`,
    evidenceBlock("excluded_paths", relativePaths(workingDirectory, excludePaths)),
    stepText,
  ].join("\n\n");
}
