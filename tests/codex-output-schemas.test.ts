import { describe, expect, it } from "@jest/globals";

import planSchema from "../assets/schemas/plan.schema.json";
import campaignSchema from "../assets/schemas/campaign.schema.json";
import executeStepSchema from "../assets/schemas/execute-step.schema.json";
import validatePlanSchema from "../assets/schemas/validate-plan.schema.json";
import pullRequestSchema from "../assets/schemas/pull-request.schema.json";
import testFailureSummarySchema from "../assets/schemas/test-failure-summary.schema.json";

type JsonSchema = {
  type?: unknown;
  additionalProperties?: unknown;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  $defs?: Record<string, JsonSchema>;
};

function expectCodexOutputSchema(schema: JsonSchema, name: string) {
  expect(schema.type).toBe("object");
  function visit(node: JsonSchema, path: string) {
    if (node.type === "object") {
      expect({ path, closed: node.additionalProperties === false }).toEqual({ path, closed: true });
      expect(node.properties).toBeDefined();
      expect(node.required?.slice().sort()).toEqual(Object.keys(node.properties ?? {}).sort());
    }
    for (const [key, child] of Object.entries({ ...node.properties, ...node.$defs })) visit(child, path + "." + key);
    if (node.items) visit(node.items, path + "[]");
  }
  visit(schema, name);
}

describe("Codex output schemas", () => {
  it("uses closed objects with all fields required at every nesting level", () => {
    expectCodexOutputSchema(planSchema as JsonSchema, "plan.schema.json");
    expectCodexOutputSchema(campaignSchema as JsonSchema, "campaign.schema.json");
    expectCodexOutputSchema(executeStepSchema as JsonSchema, "execute-step.schema.json");
    expectCodexOutputSchema(validatePlanSchema as JsonSchema, "validate-plan.schema.json");
    expectCodexOutputSchema(pullRequestSchema as JsonSchema, "pull-request.schema.json");
    expectCodexOutputSchema(testFailureSummarySchema as JsonSchema, "test-failure-summary.schema.json");
  });
});
