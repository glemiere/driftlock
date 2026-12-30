import { validateStep } from "../src/core/step/validate-step";
import { asset, fakeCodex } from "./codex-fixture";

it("returns the completed step validation", async () => {
  const answer = { valid: true, reason: "ok" };
  const sdk = fakeCodex(answer);
  const result = await validateStep({
    stepDescription: "Do something",
    executorResult: { success: true },
    codeSnapshots: { "src/file.ts": "// code" },
    validatorPath: asset("validators/step.md"),
    validateSchemaPath: asset("schemas/validate-plan.schema.json"),
    model: "test-model",
    workingDirectory: process.cwd(),
  });
  expect(result).toEqual(answer);
  expect(sdk.runStreamed).toHaveBeenCalledTimes(1);
});
