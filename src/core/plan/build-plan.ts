import { runJsonTurn, startThread } from "../utils/codex-turn";
import { evidenceBlock, relativePaths } from "../utils/prompt";
import { readTextFile } from "../../utils/fs";
import type { ReasoningEffort } from "../config-loader";
import {
  combinePrompts,
  combineWithCoreContext,
  formatCodexError,
} from "../utils/codex-utils";

type RunStreamed = typeof import("@openai/codex-sdk").Thread.prototype.runStreamed;

export type PlanThread = {
  readonly id?: string | null;
  runStreamed: RunStreamed;
  driftlock?: { model: string; reasoning?: ReasoningEffort };
};

export type PlanRevisionContext = {
  previousPlan?: unknown;
  rejectionReason?: string;
};

export type BuildPlanOptions = {
  auditorName: string;
  auditorPath: string;
  planFormatter: string;
  planSchema: unknown;
  model: string;
  reasoning?: ReasoningEffort;
  workingDirectory: string;
  coreContext?: string | null;
  excludePaths?: string[];
  turnTimeoutMs?: number;
  onEvent?: (formatted: string, colorKey?: string) => void;
  onInfo?: (message: string) => void;
  thread?: PlanThread | null;
  revision?: PlanRevisionContext;
};

export async function buildPlan(
  options: BuildPlanOptions
): Promise<{ plan: unknown; thread: PlanThread | null }> {
  const {
    auditorName,
    auditorPath,
    planFormatter,
    planSchema,
    model,
    reasoning,
    workingDirectory,
    coreContext,
    excludePaths,
    turnTimeoutMs,
    onEvent,
    onInfo,
    thread: providedThread,
    revision,
  } = options;

  onInfo?.(
    `[${auditorName}] generating plan with model: ${model}${
      reasoning ? ` (reasoning: ${reasoning})` : ""
    }`
  );

  try {
    let thread: PlanThread | null = providedThread ?? null;
    const shouldStartNewThread =
      !thread ||
      thread.driftlock?.model !== model ||
      thread.driftlock?.reasoning !== reasoning;

    if (shouldStartNewThread) {
      thread = await startPlanThread(model, reasoning, workingDirectory);
      thread.driftlock = { model, reasoning };
    }
    if (!thread) {
      throw new Error("Failed to start Codex plan thread.");
    }

    const prompt = !shouldStartNewThread && thread.id && revision
      ? buildRevisionContext({ rejectionReason: revision.rejectionReason })!
      : await loadCombinedPrompt(auditorPath, planFormatter, coreContext, revision, excludePaths ?? [], workingDirectory);
    const plan = await runJsonTurn(thread, prompt, planSchema, auditorName, turnTimeoutMs, onEvent);
    return { plan, thread };
  } catch (error) {
    const message = formatCodexError(error);
    onInfo?.(`[${auditorName}] Codex error: ${message}`);
    throw error;
  }
}

async function loadCombinedPrompt(
  auditorPath: string,
  planFormatter: string,
  coreContext?: string | null,
  revision?: PlanRevisionContext,
  excludePaths: string[] = [],
  workingDirectory?: string
): Promise<string> {
  const auditorPrompt = await readTextFile(auditorPath);
  const withFormatter = combinePrompts(auditorPrompt, planFormatter);
  const basePrompt = combineWithCoreContext(coreContext ?? null, withFormatter);
  const excludeContext =
    typeof workingDirectory === "string"
      ? buildExcludeContext(excludePaths, workingDirectory)
      : null;
  const basePromptWithExcludes = excludeContext ? `${basePrompt}\n\n${excludeContext}` : basePrompt;
  const revisionContext = buildRevisionContext(revision);
  return revisionContext
    ? `${basePromptWithExcludes}\n\n${revisionContext}`
    : basePromptWithExcludes;
}

async function startPlanThread(
  model: string,
  reasoning: ReasoningEffort | undefined,
  workingDirectory: string
) {
  return await startThread({
    model,
    modelReasoningEffort: reasoning,
    workingDirectory,
    sandboxMode: "read-only",
    skipGitRepoCheck: true,
  });
}

function buildRevisionContext(revision?: PlanRevisionContext): string | null {
  if (!revision) return null;

  return [
    evidenceBlock("plan_revision_context", revision),
    "Revise only the rejected proposal. Verify any missing evidence, retain fresh independent work and respect the original scope.",
  ].join("\n");
}

function buildExcludeContext(excludePaths: string[], workingDirectory: string): string {
  return evidenceBlock("excluded_paths", relativePaths(workingDirectory, excludePaths));
}
