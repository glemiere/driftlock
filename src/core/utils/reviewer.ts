import type { ReasoningEffort } from "../config-loader";
import { readJsonFile } from "../../utils/fs";
import { sleep } from "../../utils/sleep";
import { budgetExhausted, remainingCalls, runJsonTurn, startThread, TurnError } from "./codex-turn";

export type ReviewResult = {
  verdict: "approved" | "rejected" | "insufficient_evidence";
  reason: string;
};

export type ReviewOptions = {
  model: string;
  reasoning?: ReasoningEffort;
  workingDirectory: string;
  validateSchemaPath: string;
  turnTimeoutMs?: number;
  onEvent?: (formatted: string) => void;
  onInfo?: (message: string) => void;
  reserveCalls?: number;
};

// A rejected change is a model decision. A timeout, stream failure or bad
// response is an exception, never a reason to grant another write turn.
export async function independentReview(
  options: ReviewOptions, prompt: string, label: string
): Promise<ReviewResult> {
  const schema = await readJsonFile(options.validateSchemaPath);
  const review = async () => {
    const thread = await startThread({
      model: options.model,
      modelReasoningEffort: options.reasoning,
      workingDirectory: options.workingDirectory,
      sandboxMode: "read-only",
      skipGitRepoCheck: true,
    });
    const result = await runJsonTurn<ReviewResult>(
      thread, prompt, schema, label, options.turnTimeoutMs, options.onEvent
    );
    if (!result.reason.trim()) throw new TurnError("invalid_output", `${label} gave no evidence for its decision.`);
    return result;
  };
  try {
    return await review();
  } catch (error) {
    const transient = error instanceof TurnError && error.kind === "transport_error" &&
      /\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|502|503|504)\b/i.test(error.message);
    if (!transient || budgetExhausted() || remainingCalls() <= (options.reserveCalls ?? 0)) throw error;
    options.onInfo?.(`[${label}] transient connection failure. Retrying the read-only review once.`);
    await sleep(300);
    if (budgetExhausted()) throw error;
    try {
      return await review();
    } catch (retryError) {
      // Admission may close during backoff, e.g. after a quota refresh.
      // The first read actually failed and must still prevent publication.
      if (retryError instanceof TurnError && retryError.kind === "denied") throw error;
      throw retryError;
    }
  }
}
