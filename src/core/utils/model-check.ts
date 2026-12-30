import { withBaselineAuditor, type DriftlockConfig, type ReasoningEffort } from "../config-loader";
import { closeAccount, ProviderUnavailable, readModels, type ModelInfo } from "./codex-limits";
import {
  resolveAuditorModel, resolveAuditorReasoning, resolveExecuteStepModel, resolveExecuteStepReasoning,
  resolvePullRequestModel, resolvePullRequestReasoning, resolveValidatorModel, resolveValidatorReasoning,
} from "./model-resolver";

type Mode = "review" | "audit" | "apply" | "persist";

export async function checkModels(
  run: object, config: DriftlockConfig, auditors: string[], mode: Mode,
  warn: (message: string) => void, unscoped = true
) {
  let models: ModelInfo[];
  try {
    models = await readModels(run);
  } catch (error) {
    closeAccount(run);
    if (error instanceof ProviderUnavailable) throw error;
    // Catalog support varies by provider. Leave the caller's selection
    // untouched. A requested reserve will still require a fresh reading.
    warn("Codex model catalog unavailable. Using configured selections without a capability check.");
    return;
  }
  const unknown = new Set<string>();
  function check(role: string, model: string, effort?: ReasoningEffort) {
    if (model === "auto") return;
    const entry = models.find(item => item.model === model || item.id === model);
    if (!entry) {
      unknown.add(model);
      return;
    }
    if (effort && entry.efforts.length && !entry.efforts.includes(effort)) {
      throw new Error(`${role} requested ${model} with ${effort} reasoning. Codex advertises ${entry.efforts.join(", ")} for that model. Check driftlock.config.json.`);
    }
  }

  function checkAuditor(name: string, config: DriftlockConfig) {
    if (mode !== "apply") check(name, resolveAuditorModel(config, name), resolveAuditorReasoning(config, name));
    const reviewers = new Set(config.auditors[name].validators);
    if (mode !== "review") {
      for (const step of ["apply", "fix_regression"] as const) {
        check(`${name} ${step}`, resolveExecuteStepModel(config, name, step), resolveExecuteStepReasoning(config, name, step));
      }
      reviewers.add("execute-step").add("step");
    }
    for (const reviewer of reviewers) {
      check(`${name} ${reviewer}`, resolveValidatorModel(config, name, reviewer), resolveValidatorReasoning(config, name, reviewer));
    }
  }
  for (const name of auditors) checkAuditor(name, config);
  const baseline = config.baselines?.quality;
  const hasChecks = (["build", "lint", "test"] as const).some(key => config.qualityGate[key].enabled);
  if (mode === "audit" && unscoped && hasChecks && config.runBaselineQualityGate && baseline?.enabled) {
    checkAuditor("baseline", withBaselineAuditor(config, baseline));
  }
  if (config.pullRequest.enabled && (mode === "audit" || mode === "apply")) {
    check("PR", resolvePullRequestModel(config), resolvePullRequestReasoning(config));
  }
  if (unknown.size) warn(`Codex did not list ${[...unknown].join(", ")}. Keeping the explicit selection. Availability is unconfirmed.`);
}
