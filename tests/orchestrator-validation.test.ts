import { jest } from "@jest/globals";
import { loadConfig } from "../src/core/config-loader";
import { createPlanContext } from "../src/core/plan/planner";
import { runStep } from "../src/core/step/pipeline";
import { executeStepPhase } from "../src/core/step/step-runner";
import { validateStep } from "../src/core/step/validate-step";
import { runStepQualityGate } from "../src/core/quality/quality-gate-runner";

jest.mock("../src/core/step/step-runner", () => ({ executeStepPhase: jest.fn() }));
jest.mock("../src/core/step/validate-step", () => ({ validateStep: jest.fn() }));
jest.mock("../src/core/quality/quality-gate-runner", () => ({ runStepQualityGate: jest.fn() }));
jest.mock("../src/cli/tui", () => ({ tui: { logLeft: jest.fn(), logRight: jest.fn() } }));

async function runtime() {
  const config = await loadConfig();
  config.maxRegressionAttempts = 1;
  const context = await createPlanContext(config);
  return { config, context, cwd: process.cwd(), scope: { allowedPaths: ["main.ts"] }, auditorName: "quality" };
}

beforeEach(() => {
  jest.mocked(executeStepPhase).mockImplementation(async ({ mode, tracker }) => {
    tracker.recordAttempt();
    return {
      kind: "proceed", codeSnapshots: { "main.ts": "fixed" }, thread: null,
      execution: { mode, success: true, summary: "updated", filesWritten: ["main.ts"] },
    };
  });
  jest.mocked(runStepQualityGate).mockResolvedValue({ passed: true });
});

it("cannot skip semantic validation by going through repair mode", async () => {
  jest.mocked(validateStep).mockResolvedValue({ valid: false, reason: "wrong change" });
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
  jest.mocked(validateStep).mockResolvedValue({ valid: true });
  jest.mocked(runStepQualityGate).mockResolvedValue({ passed: false, additionalContext: "still red" });
  expect(await runStep(await runtime(), "Preserve plan", "red build")).toBe(false);
  expect(executeStepPhase).toHaveBeenCalledTimes(1);
  expect(validateStep).toHaveBeenCalledTimes(1);
  expect(runStepQualityGate).toHaveBeenCalledTimes(1);
});

it("only succeeds after a repair passes validation and the gate", async () => {
  jest.mocked(validateStep).mockResolvedValue({ valid: true });
  jest.mocked(runStepQualityGate).mockResolvedValueOnce({ passed: false, additionalContext: "test failed" });
  expect(await runStep(await runtime(), "Update main.ts")).toBe(true);
  expect(validateStep).toHaveBeenCalledTimes(2);
  expect(runStepQualityGate).toHaveBeenCalledTimes(2);
});
