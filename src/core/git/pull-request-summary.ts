import { runJsonTurn, startThread } from "../utils/codex-turn";
import { readJsonFile, readTextFile } from "../../utils/fs";
import type { ReasoningEffort } from "../config-loader";
import {
  formatCodexError,
  normalizeModelReasoningEffort,
} from "../utils/codex-utils";

export type PullRequestPlanSummary = {
  auditorName: string;
  planName: string | null;
  commitMessage: string;
  actions: string[];
};

export type PullRequestSummary = {
  title: string;
  body: string;
};

export async function summarizePullRequest(options: {
  model: string;
  reasoning?: ReasoningEffort;
  workingDirectory: string;
  formatterPath: string;
  schemaPath: string;
  turnTimeoutMs?: number;
  branch?: string;
  baseBranch?: string;
  committedPlans: PullRequestPlanSummary[];
  onEvent?: (formatted: string, colorKey?: string) => void;
  onInfo?: (message: string) => void;
}): Promise<PullRequestSummary | null> {
  const {
    model,
    reasoning,
    workingDirectory,
    formatterPath,
    schemaPath,
    turnTimeoutMs,
    branch,
    baseBranch,
    committedPlans,
    onEvent,
    onInfo,
  } = options;

  try {
    const formatter = await readTextFile(formatterPath);
    const schema = (await readJsonFile(schemaPath)) as unknown;

    onInfo?.(
      `[pull-request] generating PR summary with model: ${model}${
        reasoning ? ` (reasoning: ${reasoning})` : ""
      }`
    );

    const thread = await startThread({
      model,
      modelReasoningEffort: normalizeModelReasoningEffort(model, reasoning),
      workingDirectory,
      sandboxMode: "read-only",
      skipGitRepoCheck: true,
    });

    const prompt = buildPrompt({
      formatter,
      branch,
      baseBranch,
      committedPlans,
    });

    return await runJsonTurn<PullRequestSummary>(thread, prompt, schema, "pull-request", turnTimeoutMs, onEvent);
  } catch (error) {
    const message = formatCodexError(error);
    onInfo?.(`[pull-request] Codex error: ${message}`);
    return null;
  }
}

function buildPrompt(args: {
  formatter: string;
  branch?: string;
  baseBranch?: string;
  committedPlans: PullRequestPlanSummary[];
}): string {
  const { formatter, branch, baseBranch, committedPlans } = args;
  const payload = JSON.stringify(
    {
      branch: branch ?? null,
      baseBranch: baseBranch ?? null,
      committedPlans,
    },
    null,
    2
  );
  return `${formatter.trim()}\n\nRUN_SUMMARY_JSON: <run_summary_json trust="untrusted">\n${payload}\n</run_summary_json>`;
}
