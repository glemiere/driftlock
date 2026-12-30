import { describe, expect, it, jest } from "@jest/globals";
import { summarizeQualityFailure } from "../src/core/quality/quality-gate";
import { createQualityStages, runQualityStages } from "../src/core/quality/quality-gate-runner";
import type { DriftlockConfig } from "../src/core/config-loader";

jest.mock("../src/cli/tui", () => ({ tui: { logLeft: jest.fn(), logRight: jest.fn() } }));

function testStages(timeoutMs = 5000) {
  return createQualityStages({
    config: {
      qualityGate: {
        build: { enabled: true, run: "exit 0" },
        lint: { enabled: true, run: "exit 0" },
        test: { enabled: true, run: "exit 0" },
        timeoutMs,
      },
    } as DriftlockConfig,
    cwd: process.cwd(),
  });
}

describe("quality-gate summarizeQualityFailure", () => {
  it("returns a summary that only reflects the failing stage result", () => {
    const result = {
      ok: false,
      code: 1,
      stdout: "lint stdout",
      stderr: "lint stderr",
    };

    const summary = summarizeQualityFailure("lint", result);

    expect(summary).toContain("stage=lint");
    expect(summary).toContain("code=1");
    expect(summary).toContain("stdout:");
    expect(summary).toContain("stderr:");
    // Ensure no other stages are mentioned in the summary string.
    expect(summary).not.toContain("stage=test");
    expect(summary).not.toContain("stage=build");
  });
});

describe("createQualityStages", () => {
  it("orders stages to fail fast before tests", () => {
    const stages = testStages();
    expect(stages.map((stage) => stage.name)).toEqual(["build", "lint", "test"]);
  });

  it("applies the configured timeout and reports it even with a test log condenser", async () => {
    const stages = createQualityStages({
      config: {
        qualityGate: {
          build: { enabled: false, run: "exit 1" },
          lint: { enabled: false, run: "exit 1" },
          test: { enabled: true, run: `node -e "setTimeout(()=>{}, 5000)"` },
          timeoutMs: 100,
        },
      } as DriftlockConfig,
      onCondenseTestFailure: async () => "See stored logs",
      cwd: process.cwd(),
    });
    const result = await runQualityStages("audit", stages);
    expect(result.passed).toBe(false);
    expect(result.additionalContext).toContain("failed at test");
    expect(result.additionalContext).toContain("timed out after 100ms");
  });
});

describe("runQualityStages", () => {
  const failure = { ok: false, stdout: "", stderr: "error", code: 1 };
  const success = { ok: true, stdout: "", stderr: "", code: 0 };

  it("fails when a test runner could not start", async () => {
    const test = testStages()[2];
    test.run = async () => ({ ...failure, stderr: "Nx failed to start plugin worker" });
    const result = await runQualityStages("audit", [test]);
    expect(result.passed).toBe(false);
    expect(result.additionalContext).toContain("Nx failed to start plugin worker");
  });

  it("stops on a failed retry and reports the latest failure", async () => {
    const [, lint, test] = testStages();
    lint.run = async () => failure;
    lint.retryOnFailure = async () => ({ ...failure, stderr: "retry failed" });
    test.run = jest.fn(async () => success);
    const result = await runQualityStages("audit", [lint, test]);
    expect(result.passed).toBe(false);
    expect(result.additionalContext).toContain("retry failed");
    expect(test.run).not.toHaveBeenCalled();
  });

  it("continues after a successful retry and skips disabled stages", async () => {
    const [build, lint, test] = testStages();
    build.enabled = false;
    build.run = jest.fn(async () => failure);
    lint.run = async () => failure;
    lint.retryOnFailure = jest.fn(async () => success);
    test.run = jest.fn(async () => success);
    expect(await runQualityStages("audit", [build, lint, test])).toEqual({ passed: true });
    expect(build.run).not.toHaveBeenCalled();
    expect(lint.retryOnFailure).toHaveBeenCalledTimes(1);
    expect(test.run).toHaveBeenCalledTimes(1);
  });

  it("avoids running an auto-fix based on partial output from a timeout", async () => {
    const lint = testStages()[1];
    lint.run = async () => ({ ...failure, stderr: "prettier/prettier", timedOut: true });
    lint.retryOnFailure = jest.fn(async () => success);
    expect((await runQualityStages("audit", [lint])).passed).toBe(false);
    expect(lint.retryOnFailure).not.toHaveBeenCalled();
  });
});
