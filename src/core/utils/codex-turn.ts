import { AsyncLocalStorage } from "node:async_hooks";
import type { Thread, ThreadOptions } from "@openai/codex-sdk";
import { validateAgainstSchema } from "../../utils/schema-validator";
import { createTurnTimeout, dynamicImport, formatEvent } from "./codex-utils";
import { readCodexRemaining } from "./codex-limits";

export type RunLimits = { deadline?: number; maxTokens?: number; reserve?: number };
export type BudgetStop = "turn_limit" | "token_limit" | "time_limit" | "reserve_limit" | "usage_unavailable";

// A single run may contain parallel planners and many nested retries. Reserve
// each turn synchronously before awaiting the SDK, including failed attempts.
export class TurnBudget {
  turns = 0;
  inputTokens = 0;
  cachedInputTokens = 0;
  outputTokens = 0;

  private stop?: BudgetStop;
  firstRemaining?: number;
  lastRemaining?: number;
  usageError?: string;

  constructor(readonly maxTurns: number, readonly limits?: RunLimits) {}

  get stopReason(): BudgetStop | undefined {
    if (this.stop) return this.stop;
    if (this.turns >= this.maxTurns) return "turn_limit";
    if (this.limits?.deadline !== undefined && Date.now() >= this.limits.deadline) return "time_limit";
    if (this.limits?.maxTokens !== undefined && this.inputTokens + this.outputTokens >= this.limits.maxTokens) {
      return "token_limit";
    }
  }

  get exhausted() { return this.stopReason !== undefined; }

  // Also check before creating a branch. A failed reading must never silently
  // downgrade a session to running without the requested reserve.
  async checkReserve(): Promise<void> {
    if (this.limits?.reserve === undefined || this.exhausted) return;
    try {
      const remaining = await readCodexRemaining();
      this.firstRemaining ??= remaining;
      this.lastRemaining = remaining;
      if (remaining <= this.limits.reserve) this.stop = "reserve_limit";
    } catch (error) {
      this.stop = "usage_unavailable";
      this.usageError = error instanceof Error ? error.message : "Could not read the Codex subscription limits.";
    }
  }

  async beginTurn(): Promise<void> {
    if (this.limits?.reserve !== undefined) await this.checkReserve();
    // No await between checking the budget and reserving a turn.
    const reason = this.stopReason;
    if (reason === "turn_limit") throw new Error(`Reached the limit of ${this.maxTurns} Codex turns.`);
    if (reason) throw new Error(this.usageError ?? `Codex budget stopped the session (${reason}).`);
    this.turns++;
  }

  recordUsage(usage: { input_tokens: number; cached_input_tokens: number; output_tokens: number } | null) {
    if (!usage || ![usage.input_tokens, usage.output_tokens].every(n => Number.isSafeInteger(n) && n >= 0)) {
      if (this.limits?.maxTokens !== undefined) {
        this.stop = "usage_unavailable";
        this.usageError = "Codex returned no usable token counts. Cannot enforce --max-tokens.";
      }
      return;
    }
    this.inputTokens += usage.input_tokens;
    this.cachedInputTokens += usage.cached_input_tokens ?? 0;
    this.outputTokens += usage.output_tokens;
  }

  run<T>(fn: () => Promise<T>): Promise<T> {
    return activeRun.run(this, fn);
  }
}

const activeRun = new AsyncLocalStorage<TurnBudget>();
export const budgetStop = () => activeRun.getStore()?.stopReason;
export const budgetExhausted = () => budgetStop() !== undefined;

export async function startThread(options: ThreadOptions) {
  const { Codex } = await dynamicImport<typeof import("@openai/codex-sdk")>("@openai/codex-sdk");
  return new Codex().startThread({
    ...options,
    model: options.model === "auto" ? undefined : options.model,
    approvalPolicy: "never",
    networkAccessEnabled: false,
    webSearchMode: "disabled",
  });
}

export async function runJsonTurn<T = unknown>(
  thread: Pick<Thread, "runStreamed">,
  prompt: string,
  schema: unknown,
  label: string,
  timeoutMs?: number,
  onEvent?: (text: string) => void
): Promise<T> {
  const budget = activeRun.getStore();
  await budget?.beginTurn();
  const timeout = createTurnTimeout(timeoutMs);
  try {
    const { events } = await thread.runStreamed(prompt, { outputSchema: schema, signal: timeout.signal });
    let final: string | undefined;
    let completed = false;
    for await (const event of events) {
      onEvent?.(formatEvent(label, event));
      if (event.type === "turn.failed") throw new Error(event.error.message);
      if (event.type === "item.completed" && event.item.type === "agent_message" &&
          (!event.item.phase || event.item.phase === "final_answer")) {
        final = event.item.text;
      }
      if (event.type === "turn.completed") {
        completed = true;
        budget?.recordUsage(event.usage);
        if (budget?.usageError) throw new Error(budget.usageError);
      }
    }
    if (!completed || !final) throw new Error(`${label} did not return a completed answer.`);
    const result = JSON.parse(final);
    validateAgainstSchema(result, schema as Parameters<typeof validateAgainstSchema>[1], { schemaName: label });
    return result;
  } catch (error) {
    if (timeout.didTimeout()) throw new Error(`Codex turn timed out after ${timeoutMs}ms.`);
    throw error;
  } finally {
    timeout.clear();
  }
}
