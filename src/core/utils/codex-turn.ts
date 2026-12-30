import { AsyncLocalStorage } from "node:async_hooks";
import type { Codex, Thread, ThreadOptions } from "@openai/codex-sdk";
import { validateAgainstSchema } from "../../utils/schema-validator";
import { createTurnTimeout, dynamicImport, formatEvent } from "./codex-utils";
import { readCodexRemaining } from "./codex-limits";

export type CallFailure = "denied" | "timeout" | "transport_error" | "invalid_output" | "usage_unavailable";
export class TurnError extends Error {
  constructor(readonly kind: CallFailure, message: string) {
    super(message);
  }
}

type Usage = {
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens?: number;
  cache_write_input_tokens?: number;
  reasoning_output_tokens?: number;
};

export type CallRecord = {
  auditor?: string;
  pass?: number;
  role: string;
  model?: string;
  effort?: string;
  threadId?: string;
  promptCharacters: number;
  streamedTurns: number;
  decision?: string;
  elapsedMs: number;
  input: number;
  cached: number;
  cacheWrites: number;
  output: number;
  reasoning: number;
  status: "ok" | CallFailure;
};

// Keep only contract values in routine metrics. Never copy arbitrary model
// text, contents of evidence blocks or provider errors into the JSON digest.
const decisions = new Set([
  "approved", "rejected", "insufficient_evidence", "changed", "already_satisfied",
  "blocked", "failed", "propose", "clean",
]);
const clients = new WeakMap<TurnBudget, Promise<Codex>>();
const threadOptions = new WeakMap<object, ThreadOptions>();

export type RunLimits = { deadline?: number; maxTokens?: number; reserve?: number };
export type BudgetStop = "turn_limit" | "token_limit" | "time_limit" | "reserve_limit" | "usage_unavailable";

// A single run may contain parallel planners and many nested retries. Reserve
// each turn synchronously before awaiting the SDK, including failed attempts.
export class TurnBudget {
  turns = 0;
  readonly calls: CallRecord[] = [];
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
      const remaining = await readCodexRemaining(this);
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
    if (reason === "turn_limit") throw new TurnError("denied", `Reached the limit of ${this.maxTurns} Codex turns.`);
    if (reason) throw new TurnError("denied", this.usageError ?? `Codex budget stopped the session (${reason}).`);
    this.turns++;
  }

  recordUsage(usage: Usage | null, call?: CallRecord) {
    if (!usage || ![usage.input_tokens, usage.output_tokens].every(n => Number.isSafeInteger(n) && n >= 0)) {
      if (this.limits?.maxTokens !== undefined) {
        this.stop = "usage_unavailable";
        this.usageError = "Codex returned no usable token counts. Cannot enforce --max-tokens.";
      }
      return;
    }
    const count = (value?: number) => value && Number.isSafeInteger(value) && value > 0 ? value : 0;
    if (call) {
      call.input += usage.input_tokens;
      call.cached += count(usage.cached_input_tokens);
      call.cacheWrites += count(usage.cache_write_input_tokens);
      call.output += usage.output_tokens;
      call.reasoning += count(usage.reasoning_output_tokens);
    }
    this.inputTokens += usage.input_tokens;
    this.cachedInputTokens += count(usage.cached_input_tokens);
    this.outputTokens += usage.output_tokens;
  }

  run<T>(fn: () => Promise<T>): Promise<T> {
    return activeRun.run(this, fn);
  }
}

const activeRun = new AsyncLocalStorage<TurnBudget>();
const activeAudit = new AsyncLocalStorage<{ auditor: string; pass: number }>();
export function inAudit<T>(auditor: string, pass: number, operation: () => Promise<T>) {
  return activeAudit.run({ auditor, pass }, operation);
}
export const budgetStop = () => activeRun.getStore()?.stopReason;
export const budgetExhausted = () => budgetStop() !== undefined;

export function remainingCalls(): number {
  const budget = activeRun.getStore();
  return budget ? budget.maxTurns - budget.turns : Infinity;
}

async function createClient() {
  const { Codex } = await dynamicImport<typeof import("@openai/codex-sdk")>("@openai/codex-sdk");
  return new Codex();
}

export async function startThread(options: ThreadOptions) {
  // Share the SDK's executable/effort probe, never conversation history.
  const budget = activeRun.getStore();
  const client = (budget && clients.get(budget)) ?? createClient();
  if (budget) clients.set(budget, client);
  const thread = (await client).startThread({
    ...options,
    threadSource: "driftlock",
    model: options.model === "auto" ? undefined : options.model,
    approvalPolicy: "never",
    networkAccessEnabled: false,
    webSearchMode: "disabled",
  });
  threadOptions.set(thread, options);
  return thread;
}

export async function runJsonTurn<T = unknown>(
  thread: Pick<Thread, "runStreamed"> & Partial<Pick<Thread, "id">>,
  prompt: string,
  schema: unknown,
  label: string,
  timeoutMs?: number,
  onEvent?: (text: string) => void
): Promise<T> {
  const budget = activeRun.getStore();
  await budget?.beginTurn();
  const started = Date.now();
  const options = threadOptions.get(thread);
  const call: CallRecord = {
    ...activeAudit.getStore(),
    role: label, model: options?.model, effort: options?.modelReasoningEffort, promptCharacters: prompt.length,
    streamedTurns: 0, elapsedMs: 0, input: 0, cached: 0, cacheWrites: 0, output: 0, reasoning: 0, status: "ok",
  };
  budget?.calls.push(call);
  const timeout = createTurnTimeout(timeoutMs);
  let state: "waiting" | "active" | "complete" = "waiting";
  let final: string | undefined;
  try {
    const { events } = await thread.runStreamed(prompt, { outputSchema: schema, signal: timeout.signal });
    for await (const event of events) {
      onEvent?.(formatEvent(label, event));
      if (event.type === "error") throw new TurnError("transport_error", event.message);
      if (event.type === "turn.failed") throw new TurnError("transport_error", event.error.message);
      if (event.type === "thread.started") {
        if (state !== "waiting" || call.threadId) throw new TurnError("invalid_output", "Unexpected thread start.");
        call.threadId = event.thread_id;
      } else if (event.type === "turn.started") {
        if (state === "active") throw new TurnError("invalid_output", "Previous Codex turn did not finish.");
        call.streamedTurns++;
        state = "active";
        final = undefined;
      } else if (state !== "active") {
        throw new TurnError("invalid_output", `Unexpected ${event.type} outside a Codex turn.`);
      } else if (event.type === "item.completed" && event.item.type === "agent_message" &&
                 (!event.item.phase || event.item.phase === "final_answer")) {
        final = event.item.text;
      } else if (event.type === "turn.completed") {
        state = "complete";
        budget?.recordUsage(event.usage, call);
        if (budget?.usageError) throw new TurnError("usage_unavailable", budget.usageError);
      }
    }
    if (timeout.didTimeout()) throw new Error("Timeout");
    if (state !== "complete" || !final) throw new TurnError("invalid_output", `${label} did not return a completed answer.`);
    try {
      const result = JSON.parse(final);
      validateAgainstSchema(result, schema as Parameters<typeof validateAgainstSchema>[1], { schemaName: label });
      const decision = result?.verdict ?? result?.outcome ?? result?.disposition;
      if (decisions.has(decision)) call.decision = decision;
      return result;
    } catch (error) {
      throw new TurnError("invalid_output", error instanceof SyntaxError ? `Invalid JSON from ${label}.` : String(error));
    }
  } catch (error) {
    // A started but unmetered call makes a requested token cap unenforceable.
    if (state === "active") budget?.recordUsage(null);
    const failure = timeout.didTimeout() ? new TurnError("timeout", `Codex turn timed out after ${timeoutMs}ms.`)
      : error instanceof TurnError ? error
      : new TurnError("transport_error", error instanceof Error ? error.message : String(error));
    call.status = failure.kind;
    throw failure;
  } finally {
    call.threadId ??= thread.id ?? undefined;
    call.elapsedMs = Date.now() - started;
    timeout.clear();
  }
}
