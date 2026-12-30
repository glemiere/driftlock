import { jest } from "@jest/globals";
import { tui } from "../src/cli/tui";
import { loadConfig, type DriftlockConfig } from "../src/core/config-loader";
import { runAuditLoop } from "../src/core/orchestrator";
import { buildPlan } from "../src/core/plan/build-plan";
import { validatePlan } from "../src/core/plan/validate-plan";
import { commitPlanChanges } from "../src/core/git/git-manager";
import { executePlanItem } from "../src/core/step/pipeline";

jest.mock("../src/cli/tui", () => ({
  tui: { isExitRequested: jest.fn(), logLeft: jest.fn(), logRight: jest.fn() },
}));
jest.mock("../src/core/plan/build-plan", () => ({ buildPlan: jest.fn() }));
jest.mock("../src/core/plan/validate-plan", () => ({ validatePlan: jest.fn() }));
jest.mock("../src/core/step/pipeline", () => ({ executePlanItem: jest.fn() }));
jest.mock("../src/core/git/git-manager", () => ({
  commitPlanChanges: jest.fn(),
  assertCleanWorkingTree: jest.fn(),
}));

const plan = {
  name: "Remove unused alias", noop: false, reason: "Unused",
  plan: [{ action: "Remove alias", why: "No callers", category: "complexity", risk: "LOW",
    filesInvolved: ["a.ts"], supportiveEvidence: ["a.ts:1"], steps: ["Remove alias in a.ts"] }],
};
let config: DriftlockConfig;

beforeEach(async () => {
  config = await loadConfig();
  config.runBaselineQualityGate = false;
  for (const key of ["build", "lint", "test"] as const) config.qualityGate[key].enabled = false;
  jest.mocked(tui.isExitRequested).mockReturnValue(false);
  jest.mocked(buildPlan).mockResolvedValue({ plan, thread: null });
  jest.mocked(validatePlan).mockResolvedValue({ valid: true });
  jest.mocked(executePlanItem).mockResolvedValue(true);
  jest.mocked(commitPlanChanges).mockResolvedValue(true);
});

it("records a committed plan before honoring a queued exit", async () => {
  jest.mocked(tui.isExitRequested).mockReturnValueOnce(false).mockReturnValueOnce(true);
  const result = await runAuditLoop(["complexity"], config);
  expect(result.exitReason).toBe("user_exit");
  expect(result.committedPlans).toHaveLength(1);
  expect(commitPlanChanges).toHaveBeenCalledWith(expect.any(String), process.cwd(),
    expect.objectContaining({ allowedPaths: ["a.ts"], excludePaths: [] }));
});

it("revises rejected plans, then runs extra validators in order", async () => {
  config.validators.custom = config.validators.plan;
  config.auditors.complexity.validators.push("custom");
  jest.mocked(validatePlan).mockResolvedValueOnce({ valid: false, reason: "too vague" });
  const result = await runAuditLoop(["complexity"], config);
  expect(buildPlan).toHaveBeenCalledTimes(2);
  expect(jest.mocked(buildPlan).mock.calls[1][0].revision?.rejectionReason).toContain("too vague");
  expect(jest.mocked(validatePlan).mock.calls.map(([args]) => args.validatorName)).toEqual(["plan", "plan", "custom"]);
  expect(result.committedPlans).toHaveLength(1);
});

it("never regenerates a rejected saved plan", async () => {
  jest.mocked(validatePlan).mockResolvedValueOnce({ valid: false, reason: "no" });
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
  for (const reviewedPlan of [{ ...plan, noop: true }, {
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
  const rejected = { ...plan, plan: [{ ...plan.plan[0], action: "Different issue" }] };
  jest.mocked(buildPlan).mockResolvedValueOnce({ plan: rejected, thread: null });
  jest.mocked(validatePlan).mockResolvedValueOnce({ valid: false, reason: "missing evidence" });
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
