import { changed } from "./contracts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, jest } from "@jest/globals";

jest.mock("../src/core/git/candidate", () => ({
  captureCandidate: async () => ({ tree: "fixed", base: "initial", diff: "+const a = 1" }),
}));
jest.mock("../src/core/step/execute-plan-step");
jest.mock("../src/core/git/worktree");

import { executePlanStep } from "../src/core/step/execute-plan-step";
import { captureWorktreeSnapshot, diffWorktreeSnapshots } from "../src/core/git/worktree";
import { executeStepPhase } from "../src/core/step/step-runner";

const mockExecutePlanStep = jest.mocked(executePlanStep);
const mockCaptureWorktreeSnapshot = jest.mocked(captureWorktreeSnapshot);
const mockDiffWorktreeSnapshots = jest.mocked(diffWorktreeSnapshots);

describe("executeStepPhase", () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "driftlock-step-runner-"));
    mockExecutePlanStep.mockResolvedValue({
      result: changed("src/a.ts"), thread: null,
    });
    mockCaptureWorktreeSnapshot.mockResolvedValue({ files: new Map() });
    mockDiffWorktreeSnapshots.mockReturnValue(["src/a.ts"]);
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const run = (excludePaths: string[], allowedPaths?: string[]) => executeStepPhase({
    auditorName: "test", stepText: "Do a thing", mode: "apply", model: "test-model",
    workingDirectory: tmpDir, formatterPath: "formatter.md", schemaPath: "schema.json",
    scope: { allowedPaths, excludePaths }, excludePaths, allowedPaths, additionalContext: "",
    tracker: { recordAttempt: () => true, isExhausted: () => false }, thread: null,
  });

  it("verifies the actual Git changes against the executor report", async () => {
    fs.mkdirSync(path.join(tmpDir, "src"));
    fs.writeFileSync(path.join(tmpDir, "src/a.ts"), "export const a = 1;\n");
    const result = await run([], ["src/a.ts"]);
    expect(result).toMatchObject({
      kind: "proceed", execution: { filesWritten: ["src/a.ts"] },
    });
  });

  it("refuses both excluded and unapproved edits", async () => {
    expect((await run([path.join(tmpDir, "src")])).kind).toBe("abort");
    expect((await run([], ["src/b.ts"])).kind).toBe("abort");
  });

  it("rejects unsupported success and any new diff for an already satisfied step", async () => {
    mockExecutePlanStep.mockResolvedValueOnce({ result: { ...changed("src/a.ts"), evidence: [" "] }, thread: null });
    expect(await run([], ["src/a.ts"])).toMatchObject({ kind: "abort", reason: expect.stringContaining("evidence") });
    mockDiffWorktreeSnapshots.mockReturnValueOnce([]);
    mockExecutePlanStep.mockResolvedValueOnce({ result: { ...changed(), outcome: "already_satisfied" }, thread: null });
    expect(await run([], ["src/a.ts"])).toMatchObject({ kind: "abort", reason: expect.stringContaining("new Git changes") });
  });

  it("does not run an executor if the initial Git snapshot fails", async () => {
    mockCaptureWorktreeSnapshot.mockResolvedValueOnce(null);
    expect((await run([])).kind).toBe("abort");
    expect(mockExecutePlanStep).not.toHaveBeenCalled();
  });
});
