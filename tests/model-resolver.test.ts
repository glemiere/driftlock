import { expect, it } from "@jest/globals";
import { loadConfig } from "../src/core/config-loader";
import {
  resolveAuditorModel, resolveAuditorReasoning,
  resolveExecuteStepModel, resolveExecuteStepReasoning,
  resolveValidatorModel, resolveValidatorReasoning,
  resolvePullRequestModel, resolvePullRequestReasoning,
} from "../src/core/utils/model-resolver";

it("routes planning, edits, repairs and checks to the intended Codex models", async () => {
  const config = await loadConfig();
  for (const name of Object.keys(config.auditors)) {
    const model = ["security", "reliability"].includes(name) ? "gpt-6.3-astra" : "gpt-6.2-sol";
    expect(resolveAuditorModel(config, name)).toBe(model);
    expect(resolveAuditorReasoning(config, name)).toBe("medium");
    for (const mode of ["apply", "fix_regression"] as const) {
      expect(resolveExecuteStepModel(config, name, mode)).toBe(model);
      expect(resolveExecuteStepReasoning(config, name, mode)).toBe("medium");
    }
    for (const validator of ["plan", "step"]) {
      expect(resolveValidatorModel(config, name, validator)).toBe(model);
      expect(resolveValidatorReasoning(config, name, validator)).toBe("low");
    }
    expect(resolveValidatorModel(config, name, "execute-step")).toBe("gpt-6-luna");
    expect(resolveValidatorReasoning(config, name, "execute-step")).toBe("high");
  }
  expect(resolvePullRequestModel(config)).toBe("gpt-6-luna");
  expect(resolvePullRequestReasoning(config)).toBe("high");
});
