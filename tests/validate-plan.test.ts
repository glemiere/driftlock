import { proposal } from "./contracts";
import { fakeCodex } from "./codex-fixture";
import path from "node:path";
import { validatePlan } from "../src/core/plan/validate-plan";

const root = path.resolve(__dirname, "..");
const options = {
  auditorName: "documentation", validatorName: "plan", model: "test",
  validatorPath: path.join(root, "assets/validators/plan.md"),
  planSchemaPath: path.join(root, "assets/schemas/plan.schema.json"),
  validateSchemaPath: path.join(root, "assets/schemas/validate-plan.schema.json"),
  workingDirectory: root,
};
const plan = proposal("README.md", "Update README");

it("checks the schema and excludes before calling Codex", async () => {
  const { startThread } = fakeCodex(null);
  const invalid = await validatePlan({ ...options, plan: { ...plan, plan: [{}] } });
  expect(invalid.reason).toMatch(/missing required key/i);
  const excluded = await validatePlan({ ...options, plan, excludePaths: [path.join(root, "README.md")] });
  expect(excluded.reason).toMatch(/excluded paths/i);
  expect(startThread).not.toHaveBeenCalled();
});

it.each([true, false])("reports validator decision %s for objects and JSON strings", async valid => {
  const decision = { verdict: valid ? "approved" : "rejected", reason: valid ? "ok" : "too big" };
  fakeCodex(decision);
  const result = await validatePlan({ ...options, plan: valid ? JSON.stringify(plan) : plan });
  expect(result).toEqual(decision);
});
