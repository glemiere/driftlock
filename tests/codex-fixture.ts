import { jest } from "@jest/globals";
import path from "node:path";
import * as utils from "../src/core/utils/codex-utils";

export const asset = (name: string) => path.join(__dirname, "..", "assets", name);

// Use the real SDK adapter and shipped prompts/schemas. Replace just the
// SDK import, preserving the method binding and streamed event order.
export function fakeCodex(answer: unknown) {
  const runStreamed = jest.fn(function (this: { runStreamed: unknown }) {
    if (this.runStreamed !== runStreamed) throw new Error("Lost thread context");
    return {
      events: (async function* () {
        yield { type: "turn.started" };
        yield { type: "item.completed", item: { type: "agent_message", text: "Looking into it" } };
        yield { type: "item.completed", item: { type: "agent_message", text: JSON.stringify(answer) } };
        yield { type: "turn.completed" };
      })(),
    };
  });
  const startThread = jest.fn(() => ({ runStreamed }));
  jest.spyOn(utils, "dynamicImport").mockResolvedValue({
    Codex: class { startThread = startThread; },
  });
  return { runStreamed, startThread };
}

afterEach(() => jest.restoreAllMocks());
