import { jest } from "@jest/globals";
import { loadConfig } from "../src/core/config-loader";
import { closeAccount, ProviderUnavailable, readModels } from "../src/core/utils/codex-limits";
import { checkModels } from "../src/core/utils/model-check";
import { resolveExecuteStepModel, resolveExecuteStepReasoning } from "../src/core/utils/model-resolver";

jest.mock("../src/core/utils/codex-limits", () => ({
  ...jest.requireActual<typeof import("../src/core/utils/codex-limits")>("../src/core/utils/codex-limits"),
  readModels: jest.fn(), closeAccount: jest.fn(),
}));

it("checks the chosen roles only and supports separate repair model and effort overrides", async () => {
  const config = await loadConfig();
  config.formatters.executeStep.fixRegressionModel = "specialist";
  config.formatters.executeStep.fixRegressionReasoning = "xhigh";
  const warn = jest.fn();
  jest.mocked(readModels).mockResolvedValue([
    { id: "gpt-6.2-sol", model: "gpt-6.2-sol", efforts: ["low", "medium"] },
    { id: "specialist", model: "specialist", efforts: ["low"] },
  ]);
  expect(resolveExecuteStepModel(config, "quality")).toBe("gpt-6.2-sol");
  expect(resolveExecuteStepModel(config, "quality", "fix_regression")).toBe("specialist");
  expect(resolveExecuteStepReasoning(config, "quality", "fix_regression")).toBe("xhigh");
  await checkModels({}, config, ["quality"], "review", warn);
  expect(warn).not.toHaveBeenCalled();
  await expect(checkModels({}, config, ["quality"], "persist", warn)).rejects.toThrow(/specialist with xhigh/);
});

it("keeps explicit aliases, distinguishes missing discovery from a rejected provider and respects auto", async () => {
  const config = await loadConfig();
  const warn = jest.fn();
  jest.mocked(readModels).mockResolvedValue([]);
  config.model = "auto";
  await checkModels({}, config, ["quality"], "review", warn);
  expect(warn).not.toHaveBeenCalled();
  config.model = "private-alias";
  await checkModels({}, config, ["quality"], "review", warn);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("private-alias"));
  expect(config.model).toBe("private-alias");
  jest.mocked(readModels).mockRejectedValueOnce(new Error("disconnected"));
  await checkModels({}, config, ["quality"], "review", warn);
  expect(closeAccount).toHaveBeenCalled();
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("unavailable"));
  jest.mocked(readModels).mockRejectedValueOnce(new ProviderUnavailable("bad provider"));
  await expect(checkModels({}, config, ["quality"], "review", warn)).rejects.toThrow(/bad provider/);
});

it("checks the actual baseline validator settings only when automatic repairs can run", async () => {
  const config = await loadConfig();
  Object.assign(config.baselines!.quality!, { enabled: true, model: "fixer", reasoning: "medium" });
  jest.mocked(readModels).mockResolvedValue([{ id: "fixer", model: "fixer", efforts: ["medium"] }]);
  await checkModels({}, config, ["quality"], "persist", jest.fn());
  await checkModels({}, config, ["quality"], "audit", jest.fn(), false);
  await expect(checkModels({}, config, ["quality"], "audit", jest.fn())).rejects.toThrow(/baseline plan.*fixer with low/);
});
