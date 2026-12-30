import { changed } from "./contracts";
import path from "node:path";
import { executePlanStep } from "../src/core/step/execute-plan-step";
import { asset, fakeCodex } from "./codex-fixture";

const options = {
  stepText: "Do something", mode: "apply" as const, model: "test-model",
  workingDirectory: process.cwd(),
  formatterPath: asset("formatters/execute-step.md"),
  schemaPath: asset("schemas/execute-step.schema.json"),
};
const answer = changed("file");

it("binds the executor stream to a workspace-write thread and parses the result", async () => {
  const sdk = fakeCodex(answer);
  const { result, thread } = await executePlanStep(options);
  expect(thread).toBeTruthy();
  expect(result).toEqual(answer);
  expect(sdk.runStreamed).toHaveBeenCalledTimes(1);
  expect(sdk.startThread).toHaveBeenCalledWith(expect.objectContaining({ sandboxMode: "workspace-write" }));
});

it("rejects output reporting excluded paths before accepting execution", async () => {
  fakeCodex(changed("excluded/file.ts"));
  await expect(executePlanStep({
    ...options, excludePaths: [path.join(process.cwd(), "excluded")],
  })).rejects.toThrow(/excluded path/i);
});

it("rejects the wrong mode before accepting a patch", async () => {
  fakeCodex({ ...answer, mode: "fix_regression" });
  expect((await executePlanStep(options)).result).toBeUndefined();
});
