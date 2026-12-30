import { proposal, approved } from "./contracts";
import { jest } from "@jest/globals";
import { progress } from "../src/core/utils/progress";
import { loadConfig, type DriftlockConfig } from "../src/core/config-loader";
import { runAuditLoop } from "../src/core/orchestrator";
import { buildPlan } from "../src/core/plan/build-plan";
import { validatePlan } from "../src/core/plan/validate-plan";
import { commitPlanChanges } from "../src/core/git/git-manager";
import { executePlanItem } from "../src/core/step/pipeline";
import { runStepQualityGate } from "../src/core/quality/quality-gate-runner";
import { OutcomeTracker } from "../src/core/maintenance/outcomes";

jest.mock("../src/core/utils/progress", () => ({
  progress: { stopped: jest.fn(), log: jest.fn(), detail: jest.fn(), start: jest.fn() },
}));
jest.mock("../src/core/plan/build-plan", () => ({ buildPlan: jest.fn() }));
jest.mock("../src/core/plan/validate-plan", () => ({ validatePlan: jest.fn() }));
jest.mock("../src/core/step/pipeline", () => ({ executePlanItem: jest.fn() }));
jest.mock("../src/core/quality/quality-gate-runner", () => ({
  runStepQualityGate: jest.fn(), createTestFailureCondenser: jest.fn(),
}));
jest.mock("../src/core/git/rollback", () => ({ rollbackWorkingTree: jest.fn() }));
jest.mock("../src/core/git/git-manager", () => ({
  commitPlanChanges: jest.fn(),
  assertCleanWorkingTree: jest.fn(),
}));

const plan = proposal("README.md", "Remove alias");
let config: DriftlockConfig;

beforeEach(async () => {
  config = await loadConfig();
  config.runBaselineQualityGate = false;
  for (const key of ["build", "lint", "test"] as const) config.qualityGate[key].enabled = false;
  jest.mocked(progress.stopped).mockReturnValue(false);
  jest.mocked(progress.start).mockReturnValue({ success: jest.fn(), failure: jest.fn() });
  jest.mocked(buildPlan).mockResolvedValue({ plan, thread: null });
  jest.mocked(validatePlan).mockResolvedValue(approved);
  jest.mocked(executePlanItem).mockImplementation(async (item, runtime) => {
    runtime.scope.approvedBase = "base";
    runtime.scope.approvedTree = "reviewed";
    runtime.remainingSteps -= item.steps.length;
    return true;
  });
  jest.spyOn(OutcomeTracker.prototype, "measure").mockResolvedValue({
    outcome: { introduced: 0, increased: 0, reduced: 0, resolved: 0, remaining: 0, limited: false, objectives: [], productionLineDelta: 0 },
    committed: () => { },
  });
  jest.mocked(commitPlanChanges).mockResolvedValue(true);
});

it("records a committed plan before honoring a queued exit", async () => {
  jest.mocked(progress.stopped).mockReturnValueOnce(false).mockReturnValueOnce(true);
  const result = await runAuditLoop(["complexity"], config);
  expect(result.exitReason).toBe("user_exit");
  expect(result.committedPlans).toHaveLength(1);
  expect(commitPlanChanges).toHaveBeenCalledWith(expect.any(String), process.cwd(),
    expect.objectContaining({ allowedPaths: ["README.md"], excludePaths: [] }));
});

function enableBaseline() {
  config.runBaselineQualityGate = true;
  config.qualityGate.test.enabled = true;
  config.baselines!.quality!.enabled = true;
  jest.mocked(runStepQualityGate).mockResolvedValueOnce({ passed: false, additionalContext: "first failing test" })
    .mockResolvedValue({ passed: true });
}

it("cannot hide a failed baseline review by rerunning an unchanged flaky test", async () => {
  enableBaseline();
  jest.mocked(validatePlan).mockRejectedValueOnce(new Error("provider unavailable"));
  await expect(runAuditLoop(["quality"], config)).rejects.toThrow("provider unavailable");
  expect(runStepQualityGate).toHaveBeenCalledTimes(1);
  expect(executePlanItem).not.toHaveBeenCalled();
  expect(commitPlanChanges).not.toHaveBeenCalled();
});

it("only retries a baseline fix with a concrete failed check and carries its evidence", async () => {
  enableBaseline();
  jest.mocked(executePlanItem).mockImplementationOnce(async (_, runtime) => {
    runtime.failedCheck = "expected 3, received 4";
    return false;
  });
  const result = await runAuditLoop(["quality"], config, undefined, { maxCommits: 1 });
  expect(result.committedPlans[0].auditorName).toBe("baseline");
  expect(runStepQualityGate).toHaveBeenCalledTimes(1);
  expect(buildPlan).toHaveBeenCalledTimes(2);
  const context = jest.mocked(buildPlan).mock.calls[1][0].coreContext;
  expect(context).toContain("first failing test");
  expect(context).toContain("expected 3, received 4");
});

it("revises rejected plans, then runs extra validators in order", async () => {
  config.validators.custom = config.validators.plan;
  config.auditors.complexity.validators.push("custom");
  jest.mocked(validatePlan).mockResolvedValueOnce({ verdict: "rejected", reason: "too vague" });
  const result = await runAuditLoop(["complexity"], config);
  expect(buildPlan).toHaveBeenCalledTimes(2);
  expect(jest.mocked(buildPlan).mock.calls[1][0].revision?.rejectionReason).toContain("too vague");
  expect(jest.mocked(validatePlan).mock.calls.map(([args]) => args.validatorName)).toEqual(["plan", "plan", "custom"]);
  expect(result.committedPlans).toHaveLength(1);
});

it("never regenerates a rejected saved plan", async () => {
  jest.mocked(validatePlan).mockResolvedValueOnce({ verdict: "rejected", reason: "no" });
  const result = await runAuditLoop(["complexity"], config, undefined, { reviewedPlan: plan });
  expect(result.exitReason).toBe("failed");
  expect(buildPlan).not.toHaveBeenCalled();
  expect(executePlanItem).not.toHaveBeenCalled();
});

it("stops on one empty pass even when many rounds are permitted", async () => {
  jest.mocked(commitPlanChanges).mockResolvedValue(false);
  const result = await runAuditLoop(["complexity", "quality"], config, undefined, { rounds: 30 });
  expect(result.exitReason).toBe("no_more_plans");
  expect(buildPlan).toHaveBeenCalledTimes(2);
});

it("bounds commits and repeated failures", async () => {
  const result = await runAuditLoop(["complexity", "quality"], config, undefined, { rounds: 10, maxCommits: 1 });
  expect(result.exitReason).toBe("commit_limit");
  jest.mocked(buildPlan).mockRejectedValue(new Error("unavailable"));
  const failure = await runAuditLoop(["complexity"], config, undefined, { rounds: 10 });
  expect(failure.failures).toEqual(["complexity"]);
  expect(buildPlan).toHaveBeenCalledTimes(2);
});

it("rejects out of scope plans, excessive risk and contradictory no-ops before editing", async () => {
  config.maxPlanRetries = 0;
  for (const reviewedPlan of [{ ...plan, disposition: "clean" }, {
    ...plan, plan: [{ ...plan.plan[0], risk: "HIGH" }],
  }]) {
    const result = await runAuditLoop(["quality"], config, undefined, { reviewedPlan });
    expect(result.failures).toEqual(["quality"]);
  }
  await runAuditLoop(["quality"], config, undefined, { focus: { paths: ["src"] } });
  expect(executePlanItem).not.toHaveBeenCalled();
});

it("keeps productive auditors running after a terminal rejection without retrying the failed auditor", async () => {
  config.maxPlanRetries = 0;
  const rejected = { ...plan, plan: [{ ...plan.plan[0], action: "Different issue", category: "another" }] };
  jest.mocked(buildPlan).mockResolvedValueOnce({ plan: rejected, thread: null });
  jest.mocked(validatePlan).mockResolvedValueOnce({ verdict: "rejected", reason: "missing evidence" });
  const result = await runAuditLoop(["quality", "complexity"], config, undefined, { persist: true });
  expect(result.exitReason).toBe("failed");
  expect(result.committedPlans).toHaveLength(1);
  expect(result.failures).toEqual(["quality"]);
  expect(result.rejections).toBe(1);
  expect(result.notes.get("quality")).toContain("missing evidence");
  expect(jest.mocked(buildPlan).mock.calls.map(([call]) => call.auditorName)).toEqual([
    "quality", "complexity", "complexity",
  ]);
  expect(jest.mocked(buildPlan).mock.calls[1][0].planFormatter).toContain("missing evidence");
  expect(executePlanItem).toHaveBeenCalledTimes(1);
});
