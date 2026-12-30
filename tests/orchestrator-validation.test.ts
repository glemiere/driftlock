import { changed, approved } from "./contracts";
import { jest } from "@jest/globals";
import { loadConfig } from "../src/core/config-loader";
import { createPlanContext } from "../src/core/plan/planner";
import { runStep } from "../src/core/step/pipeline";
import { executeStepPhase } from "../src/core/step/step-runner";
import { validateStep } from "../src/core/step/validate-step";
import { validateExecuteStep } from "../src/core/step/validate-execute-step";
import { runStepQualityGate } from "../src/core/quality/quality-gate-runner";

jest.mock("../src/core/git/candidate", () => ({ assertCandidate: jest.fn() }));
jest.mock("../src/core/step/step-runner", () => ({ executeStepPhase: jest.fn() }));
jest.mock("../src/core/step/validate-step", () => ({ validateStep: jest.fn() }));
jest.mock("../src/core/step/validate-execute-step", () => ({ validateExecuteStep: jest.fn() }));
jest.mock("../src/core/quality/quality-gate-runner", () => ({ runStepQualityGate: jest.fn() }));
jest.mock("../src/cli/tui", () => ({ tui: { logLeft: jest.fn(), logRight: jest.fn() } }));

async function runtime() {
  const config = await loadConfig();
  config.maxRegressionAttempts = 1;
  const context = await createPlanContext(config);
  return { config, context, remainingSteps: 1, compact: false, previousSteps: [], cwd: process.cwd(), scope: { allowedPaths: ["main.ts"] }, auditorName: "quality" };
}

beforeEach(() => {
  jest.mocked(validateExecuteStep).mockResolvedValue(approved);
  jest.mocked(executeStepPhase).mockImplementation(async ({ mode, tracker }) => {
    tracker.recordAttempt();
    return {
      kind: "proceed", candidate: { base: "a", tree: "b", files: ["main.ts"], diff: "diff" }, thread: null,
      execution: { ...changed("main.ts"), mode },
    };
  });
  jest.mocked(runStepQualityGate).mockResolvedValue({ passed: true });
});

it("cannot skip semantic validation by going through repair mode", async () => {
  jest.mocked(validateStep).mockResolvedValue({ verdict: "rejected", reason: "wrong change" });
  expect(await runStep(await runtime(), "Repair main.ts")).toBe(false);
  expect(validateStep).toHaveBeenCalledTimes(2);
  expect(runStepQualityGate).not.toHaveBeenCalled();
  const repair = jest.mocked(executeStepPhase).mock.calls[1][0];
  expect(repair).toMatchObject({
    stepText: "Repair main.ts", mode: "fix_regression", allowedPaths: ["main.ts"],
    additionalContext: expect.stringContaining("wrong change"),
  });
});

it("rechecks final gate repairs and respects their attempt limit", async () => {
  jest.mocked(validateStep).mockResolvedValue(approved);
  jest.mocked(runStepQualityGate).mockResolvedValue({ passed: false, additionalContext: "still red" });
  expect(await runStep(await runtime(), "Preserve plan", "red build")).toBe(false);
  expect(executeStepPhase).toHaveBeenCalledTimes(1);
  expect(validateStep).toHaveBeenCalledTimes(1);
  expect(runStepQualityGate).toHaveBeenCalledTimes(1);
});

it("only succeeds after a repair passes validation and the gate", async () => {
  jest.mocked(validateStep).mockResolvedValue(approved);
  jest.mocked(runStepQualityGate).mockResolvedValueOnce({ passed: false, additionalContext: "test failed" });
  expect(await runStep(await runtime(), "Update main.ts")).toBe(true);
  expect(validateStep).toHaveBeenCalledTimes(2);
  expect(runStepQualityGate).toHaveBeenCalledTimes(2);
});

it("runs a focused check before paid review and keeps both reviewers on compact repairs", async () => {
  const state = await runtime();
  state.config.qualityGate.step = "npm run test:focused";
  state.compact = true;
  jest.mocked(validateStep).mockResolvedValue(approved);
  jest.mocked(runStepQualityGate).mockResolvedValueOnce({ passed: false, additionalContext: "expected value 3" });
  expect(await runStep(state, "Update main.ts")).toBe(true);
  expect(executeStepPhase).toHaveBeenCalledTimes(2);
  expect(validateExecuteStep).toHaveBeenCalledTimes(1);
  expect(validateStep).toHaveBeenCalledTimes(1);
  expect(jest.mocked(validateStep).mock.calls[0][0]).toMatchObject({
    targetedCheckPassed: true, failure: "expected value 3", executorResult: { mode: "fix_regression" },
  });
  const gate = jest.mocked(runStepQualityGate).mock;
  expect(gate.calls.map(([check]) => check.stepLabel)).toEqual(["targeted check", "targeted check", "final pre-commit check"]);
  expect(gate.invocationCallOrder[1]).toBeLessThan(jest.mocked(validateExecuteStep).mock.invocationCallOrder[0]);
  expect(gate.invocationCallOrder[2]).toBeGreaterThan(jest.mocked(validateStep).mock.invocationCallOrder[0]);
});

it("uses a focused check on intermediate steps without repeating the full suite", async () => {
  const state = await runtime();
  state.config.qualityGate.step = "npm run test:focused";
  state.remainingSteps = 2;
  jest.mocked(validateStep).mockResolvedValue(approved);
  expect(await runStep(state, "Update main.ts")).toBe(true);
  expect(runStepQualityGate).toHaveBeenCalledTimes(1);
  expect(jest.mocked(runStepQualityGate).mock.calls[0][0].targeted).toBe(true);
});

it("never asks a writer to solve unavailable infrastructure or insufficient review evidence", async () => {
  jest.mocked(validateStep).mockResolvedValue(approved);
  jest.mocked(runStepQualityGate).mockResolvedValue({ passed: false, infrastructure: true, additionalContext: "worker failed" });
  expect(await runStep(await runtime(), "Check")).toBe(false);
  expect(executeStepPhase).toHaveBeenCalledTimes(1);
  jest.mocked(validateStep).mockResolvedValue({ verdict: "insufficient_evidence", reason: "Missing caller" });
  expect(await runStep(await runtime(), "Check")).toBe(false);
  expect(executeStepPhase).toHaveBeenCalledTimes(2);
  expect(runStepQualityGate).toHaveBeenCalledTimes(1);
});
