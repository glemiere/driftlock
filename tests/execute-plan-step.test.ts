import path from "node:path";
import { executePlanStep } from "../src/core/step/execute-plan-step";
import { asset, fakeCodex } from "./codex-fixture";

const options = {
  stepText: "Do something", mode: "apply" as const, model: "test-model",
  workingDirectory: process.cwd(),
  formatterPath: asset("formatters/execute-step.md"),
  schemaPath: asset("schemas/execute-step.schema.json"),
};
const answer = {
  success: true, summary: "ok", details: "detail", mode: "apply",
  filesTouched: ["file"], filesWritten: ["file"],
  patch: "--- a/file\n+++ b/file\n@@\n-foo\n+bar\n",
};

it("binds the executor stream to a workspace-write thread and parses the result", async () => {
  const sdk = fakeCodex(answer);
  const { result, thread } = await executePlanStep(options);
  expect(thread).toBeTruthy();
  expect(result).toEqual(answer);
  expect(sdk.runStreamed).toHaveBeenCalledTimes(1);
  expect(sdk.startThread).toHaveBeenCalledWith(expect.objectContaining({ sandboxMode: "workspace-write" }));
});

it("rejects output touching excluded paths even when only reported in a patch", async () => {
  fakeCodex({ ...answer, patch: "--- a/excluded/file.ts\n+++ b/excluded/file.ts\n@@\n-foo\n+bar\n" });
  await expect(executePlanStep({
    ...options, excludePaths: [path.join(process.cwd(), "excluded")],
  })).rejects.toThrow(/excluded path/i);
});

it("rejects the wrong mode before accepting a patch", async () => {
  fakeCodex({ ...answer, mode: "fix_regression" });
  expect((await executePlanStep(options)).result).toBeUndefined();
});
