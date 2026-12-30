import { validateStep } from "../src/core/step/validate-step";
import { asset, fakeCodex } from "./codex-fixture";
import { changed } from "./contracts";

it("returns the completed step validation", async () => {
  const answer = { verdict: "approved", reason: "ok" };
  const sdk = fakeCodex(answer);
  const result = await validateStep({
    stepDescription: "Do something",
    executorResult: changed("src/file.ts"),
    candidate: { base: "sha", tree: "tree", files: ["src/file.ts"], diff: "+// code" },
    validatorPath: asset("validators/step.md"),
    validateSchemaPath: asset("schemas/validate-plan.schema.json"),
    model: "test-model",
    workingDirectory: process.cwd(),
  });
  expect(result).toEqual(answer);
  expect(sdk.runStreamed).toHaveBeenCalledTimes(1);
});
