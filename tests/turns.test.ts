import type { Thread, ThreadEvent } from "@openai/codex-sdk";
import { TurnBudget, runJsonTurn } from "../src/core/utils/codex-turn";
import { reviewInParallel } from "../src/cli/commands/review";

const answer = { type: "item.completed", item: { type: "agent_message", text: '{"valid":true}' } };
const completed = { type: "turn.completed", usage: { input_tokens: 7, cached_input_tokens: 2, output_tokens: 3 } };
const run = (...items: unknown[]) => {
  const thread: Pick<Thread, "runStreamed"> = {
    runStreamed: async () => ({ events: (async function* () { yield* items as ThreadEvent[]; })() }),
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
