import { proposal } from "./contracts";
import { describe, expect, it } from "@jest/globals";
import planSchema from "../assets/schemas/plan.schema.json";
import { validateAgainstSchema } from "../src/utils/schema-validator";

const schemaName = "Plan schema";

const basePlan = proposal("file.ts", "Do something");

describe("plan schema", () => {
  it("rejects numeric risk", () => {
    const invalid = {
      ...basePlan,
      plan: [{ ...basePlan.plan[0], risk: 1 as unknown as string }],
    };

    expect(() => validateAgainstSchema(invalid, planSchema, { schemaName })).toThrow(
      /expected string/i
    );
  });

  it("rejects plans with more than 3 items (maxItems)", () => {
    const invalid = {
      ...basePlan,
      plan: [basePlan.plan[0], basePlan.plan[0], basePlan.plan[0], basePlan.plan[0]],
    };

    expect(() => validateAgainstSchema(invalid, planSchema, { schemaName })).toThrow(
      /at most 3 item/i
    );
  });

  it("rejects missing top-level name", () => {
    const invalid = { ...basePlan };
    delete (invalid as { name?: string }).name;
    expect(() => validateAgainstSchema(invalid, planSchema, { schemaName })).toThrow(
      /missing required key "name"/i
    );
  });

  it.each(["filesInvolved", "supportiveEvidence"])("requires non-empty %s for edits", key => {
    const invalid = { ...basePlan, plan: [{ ...basePlan.plan[0], [key]: [] }] };
    expect(() => validateAgainstSchema(invalid, planSchema, { schemaName })).toThrow(/at least 1 item/i);
  });

  it("caps an action at five steps", () => {
    const invalid = { ...basePlan, plan: [{ ...basePlan.plan[0], steps: Array(6).fill("step") }] };
    expect(() => validateAgainstSchema(invalid, planSchema, { schemaName })).toThrow(/at most 5 item/i);
  });

  it("still allows a no-op without proposing any edits", () => {
    const valid = { ...basePlan, disposition: "clean", plan: [], reason: "No applicable changes" };
    expect(() => validateAgainstSchema(valid, planSchema, { schemaName })).not.toThrow();
  });

  it("rejects nested objects in filesInvolved", () => {
    const invalid = {
      ...basePlan,
      plan: [
        {
          ...basePlan.plan[0],
          filesInvolved: [{ file: "nested" }],
        },
      ],
    };

    expect(() => validateAgainstSchema(invalid, planSchema, { schemaName })).toThrow(
      /expected string/i
    );
  });

  it("rejects unknown fields in plan items", () => {
    const invalid = {
      ...basePlan,
      plan: [
        {
          ...basePlan.plan[0],
          extraField: "nope",
        },
      ],
    };

    expect(() => validateAgainstSchema(invalid, planSchema, { schemaName })).toThrow(
      /unknown key "extraField"/i
    );
  });

  it("allows custom category values", () => {
    const valid = {
      ...basePlan,
      plan: [
        {
          ...basePlan.plan[0],
          category: "custom-auditor",
        },
      ],
    };

    expect(() => validateAgainstSchema(valid, planSchema, { schemaName })).not.toThrow();
  });

  it("rejects missing steps", () => {
    const invalid = {
      ...basePlan,
      plan: [
        {
          action: "Do something",
          why: "Because",
          filesInvolved: ["file.ts"],
          category: "security",
          risk: "LOW",
        },
      ],
    };

    expect(() => validateAgainstSchema(invalid, planSchema, { schemaName })).toThrow(
      /missing required key "steps"/i
    );
  });

  it("rejects empty steps array", () => {
    const invalid = {
      ...basePlan,
      plan: [
        {
          ...basePlan.plan[0],
          steps: [],
        },
      ],
    };

    expect(() => validateAgainstSchema(invalid, planSchema, { schemaName })).toThrow(
      /at least 1 item/i
    );
  });

  it("rejects non-string steps", () => {
    const invalid = {
      ...basePlan,
      plan: [
        {
          ...basePlan.plan[0],
          steps: ["valid", 123],
        },
      ],
    };

    expect(() => validateAgainstSchema(invalid, planSchema, { schemaName })).toThrow(
      /expected string/i
    );
  });

  it("rejects missing risk", () => {
    const invalid = {
      ...basePlan,
      plan: [
        {
          action: "Do something",
          why: "Because",
          filesInvolved: ["file.ts"],
          supportiveEvidence: basePlan.plan[0].supportiveEvidence,
          category: "security",
          steps: ["step"],
        },
      ],
    };

    expect(() => validateAgainstSchema(invalid, planSchema, { schemaName })).toThrow(
      /missing required key "risk"/i
    );
  });

  it("allows noop plan with reason", () => {
    const valid = {
      ...basePlan,
      disposition: "clean",
      reason: "No changes required",
      plan: [],
    };

    expect(() => validateAgainstSchema(valid, planSchema, { schemaName })).not.toThrow();
  });

  it("rejects noop without reason", () => {
    const invalid = {
      name: "noop",
      disposition: "clean",
      plan: [],
    };

    expect(() => validateAgainstSchema(invalid, planSchema, { schemaName })).toThrow(
      /missing required key "reason"/i
    );
  });

  it("allows structured evidence from more than one location", () => {
    const valid = {
      ...basePlan,
      plan: [
        {
          ...basePlan.plan[0],
          supportiveEvidence: [
            ...basePlan.plan[0].supportiveEvidence,
            { path: "src/service.ts", symbol: "check", startLine: 40, endLine: 80, observation: "duplicated validation" },
          ],
        },
      ],
    };

    expect(() => validateAgainstSchema(valid, planSchema, { schemaName })).not.toThrow();
  });
});
