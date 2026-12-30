import { jest } from "@jest/globals";
import path from "node:path";
import { validatePlan } from "../src/core/plan/validate-plan";
import { startThread } from "../src/core/utils/codex-turn";

jest.mock("../src/core/utils/codex-turn", () => ({
  ...jest.requireActual<typeof import("../src/core/utils/codex-turn")>("../src/core/utils/codex-turn"),
  startThread: jest.fn(),
}));

const root = path.resolve(__dirname, "..");
const options = {
  auditorName: "documentation", validatorName: "plan", model: "test",
  validatorPath: path.join(root, "assets/validators/plan.md"),
  planSchemaPath: path.join(root, "assets/schemas/plan.schema.json"),
  validateSchemaPath: path.join(root, "assets/schemas/validate-plan.schema.json"),
  workingDirectory: root,
};
const plan = {
  name: "Update README", noop: false, reason: "Incorrect instructions",
  plan: [{
    action: "Update README", why: "Clarity", filesInvolved: ["README.md"],
    steps: ["Edit README"], supportiveEvidence: ["Outdated instructions in README.md"],
    category: "Documentation", risk: "LOW",
  }],
};

it("checks the schema and excludes before calling Codex", async () => {
  const invalid = await validatePlan({ ...options, plan: { ...plan, plan: [{}] } });
  expect(invalid.reason).toMatch(/missing required key/i);
  const excluded = await validatePlan({ ...options, plan, excludePaths: [path.join(root, "README.md")] });
  expect(excluded.reason).toMatch(/excluded paths/i);
  expect(startThread).not.toHaveBeenCalled();
});

it.each([true, false])("reports validator decision %s for objects and JSON strings", async valid => {
  const decision = { valid, reason: valid ? "ok" : "too big" };
  jest.mocked(startThread).mockResolvedValue({
    runStreamed: async () => ({
      events: (async function* () {
        yield { type: "item.completed", item: { type: "agent_message", text: JSON.stringify(decision) } };
        yield { type: "turn.completed" };
      })(),
    }),
  } as Awaited<ReturnType<typeof startThread>>);
  const result = await validatePlan({ ...options, plan: valid ? JSON.stringify(plan) : plan });
  expect(result).toEqual(decision);
});
