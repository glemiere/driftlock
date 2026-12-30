import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, jest } from "@jest/globals";

const mockExecutePlanStep = jest.fn();
jest.mock("../src/core/step/execute-plan-step", () => ({
  executePlanStep: (...args: unknown[]) => mockExecutePlanStep(...args),
}));

const mockCaptureWorktreeSnapshot = jest.fn();
const mockDiffWorktreeSnapshots = jest.fn();
jest.mock("../src/core/git/worktree", () => ({
  captureWorktreeSnapshot: (...args: unknown[]) => mockCaptureWorktreeSnapshot(...args),
  diffWorktreeSnapshots: (...args: unknown[]) => mockDiffWorktreeSnapshots(...args),
}));

import { executeStepPhase } from "../src/core/step/step-runner";

describe("executeStepPhase", () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "driftlock-step-runner-"));
    mockExecutePlanStep.mockResolvedValue({
      result: { success: true, summary: "ok", mode: "apply" }, thread: null,
    });
    mockCaptureWorktreeSnapshot.mockResolvedValue({ files: new Map() });
    mockDiffWorktreeSnapshots.mockReturnValue(["src/a.ts"]);
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const run = (excludePaths: string[], allowedPaths?: string[]) => executeStepPhase({
    auditorName: "test", stepText: "Do a thing", mode: "apply", model: "test-model",
    workingDirectory: tmpDir, formatterPath: "formatter.md", schemaPath: "schema.json",
    excludePaths, allowedPaths, additionalContext: "",
    tracker: { recordAttempt: () => true, isExhausted: () => false }, thread: null,
  });

  it("uses actual Git changes when the executor omits file metadata", async () => {
    fs.mkdirSync(path.join(tmpDir, "src"));
    fs.writeFileSync(path.join(tmpDir, "src/a.ts"), "export const a = 1;\n");
    const result = await run([], ["src/a.ts"]);
    expect(result).toMatchObject({
      kind: "proceed", execution: { filesTouched: ["src/a.ts"], filesWritten: ["src/a.ts"] },
    });
  });

  it("refuses both excluded and unapproved edits", async () => {
    expect((await run([path.join(tmpDir, "src")])).kind).toBe("abort");
    expect((await run([], ["src/b.ts"])).kind).toBe("abort");
  });

  it("does not run an executor if the initial Git snapshot fails", async () => {
    mockCaptureWorktreeSnapshot.mockResolvedValueOnce(null);
    expect((await run([])).kind).toBe("abort");
    expect(mockExecutePlanStep).not.toHaveBeenCalled();
  });
});
