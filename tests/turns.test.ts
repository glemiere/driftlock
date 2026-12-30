import { jest } from "@jest/globals";
import * as sdkUtils from "../src/core/utils/codex-utils";
import type { Thread, ThreadEvent } from "@openai/codex-sdk";
import { TurnBudget, runJsonTurn, startThread } from "../src/core/utils/codex-turn";
import { reviewInParallel } from "../src/cli/commands/review";

const started = { type: "turn.started" };
const answer = { type: "item.completed", item: { type: "agent_message", text: '{"valid":true}' } };
const completed = { type: "turn.completed", usage: { input_tokens: 7, cached_input_tokens: 2, output_tokens: 3 } };
const run = (...items: unknown[]) => {
  const thread: Pick<Thread, "runStreamed"> = {
    runStreamed: async () => ({ events: (async function* () { yield* [started, ...items] as ThreadEvent[]; })() }),
  };
  return runJsonTurn(thread, "prompt", { type: "object", required: ["valid"] }, "test");
};

it("discards partial, malformed, and subsequently failed answers", async () => {
  await expect(run(answer)).rejects.toThrow(/completed answer/);
  await expect(run(answer, { type: "turn.failed", error: { message: "offline" } })).rejects.toThrow(/offline/);
  await expect(run({ ...answer, item: { ...answer.item, phase: "commentary" } }, completed)).rejects.toThrow();
  await expect(run({ ...answer, item: { ...answer.item, text: "{}" } }, completed)).rejects.toThrow(/missing/);
});

it("atomically limits concurrent turns and aggregates reported usage", async () => {
  const budget = new TurnBudget(2);
  const results = await budget.run(() => Promise.allSettled([
    run(answer, completed), run(answer, completed), run(answer, completed),
  ]));
  expect(results.map(r => r.status)).toEqual(["fulfilled", "fulfilled", "rejected"]);
  expect(budget).toMatchObject({ turns: 2, inputTokens: 14, cachedInputTokens: 4, outputTokens: 6 });
});

it("bounds parallel reviews, preserves selection order, and reports partial failure", async () => {
  let active = 0;
  let peak = 0;
  const names = ["slow", "error", "fast", "last"];
  const results = await reviewInParallel(names, 2, async name => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, name === "slow" ? 20 : 1));
    active--;
    if (name === "error") throw new Error("offline");
    return { status: "noop", reason: "no work" };
  });
  expect(peak).toBe(2);
  expect(results.map(item => item.auditor)).toEqual(names);
  expect(results[1]).toMatchObject({ status: "failed", reason: "offline" });
});

it("requires an answer from the last complete turn and rejects fatal or trailing events", async () => {
  await expect(run(answer, completed, { type: "error", message: "fatal" })).rejects.toThrow("fatal");
  await expect(run(answer, completed, started)).rejects.toThrow(/completed answer/);
  await expect(run(answer, completed, started, completed)).rejects.toThrow(/completed answer/);
  await expect(run(answer, completed, completed)).rejects.toThrow(/outside/);
  await expect(run(answer, completed, answer)).rejects.toThrow(/outside/);
  await expect(run(started, answer, completed)).rejects.toThrow(/did not finish/);
});

it("charges multiple streamed turns to one call without counting token subsets twice", async () => {
  const budget = new TurnBudget(2, { maxTokens: 21 });
  const last = { ...answer, item: { ...answer.item, text: '{"valid":false}', phase: "final_answer" } };
  const usage = { ...completed.usage, reasoning_output_tokens: 1, cache_write_input_tokens: 3 };
  const result = await budget.run(() => run(answer, completed, started, last, { ...completed, usage }));
  expect(result).toEqual({ valid: false });
  expect(budget.exhausted).toBe(false);
  expect(budget.calls).toMatchObject([{ input: 14, cached: 4, output: 6, reasoning: 1, cacheWrites: 3, streamedTurns: 2, status: "ok" }]);
});

it("stops spending under a token cap when a started turn fails or ends without usage", async () => {
  for (const events of [[], [answer], [answer, completed, started], [{ type: "turn.failed", error: { message: "offline" } }]]) {
    const budget = new TurnBudget(3, { maxTokens: 100 });
    await expect(budget.run(() => run(...events))).rejects.toThrow();
    expect(budget.stopReason).toEqual("usage_unavailable");
    await expect(budget.beginTurn()).rejects.toThrow(/token counts/);
    expect(budget.turns).toBe(1);
  }
});

it("reuses one SDK client per budget and keeps independent read-only threads", async () => {
  let clients = 0;
  const threads = jest.fn(() => ({ runStreamed: async () => ({
    events: (async function* () {
      yield { type: "thread.started", thread_id: "fixture-thread" };
      yield started;
      yield answer;
      yield completed;
    })(),
  }) }));
  const loader = jest.spyOn(sdkUtils, "dynamicImport").mockResolvedValue({
    Codex: class { constructor() { clients++; } startThread = threads; },
  });
  try {
    const settings = { model: "test-model", modelReasoningEffort: "high", sandboxMode: "read-only" } as const;
    const budget = new TurnBudget(3);
    await budget.run(async () => {
      const [first, second] = await Promise.all([startThread(settings), startThread(settings)]);
      expect(first).not.toBe(second);
      await runJsonTurn(first, "private prompt", { type: "object" }, "validator");
    });
    expect(clients).toBe(1);
    expect(threads).toHaveBeenCalledWith(expect.objectContaining({
      threadSource: "driftlock", sandboxMode: "read-only", approvalPolicy: "never", networkAccessEnabled: false,
    }));
    expect(budget.calls).toMatchObject([{
      role: "validator", threadId: "fixture-thread", model: settings.model, effort: "high",
      status: "ok", input: 7, cached: 2, output: 3, promptCharacters: 14,
    }]);
    expect(JSON.stringify(budget)).not.toContain("private prompt");
    await new TurnBudget(1).run(() => startThread(settings));
    expect(clients).toBe(2);
  } finally {
    loader.mockRestore();
  }
});
