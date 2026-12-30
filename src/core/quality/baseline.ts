import { withBaselineAuditor, type DriftlockConfig } from "../config-loader";
import { assertCleanWorkingTree, type GitContext } from "../git/git-manager";
import type { AuditOptions, CommittedPlanSummary } from "../orchestrator";
import { runSingleAuditor, type Session } from "../plan/apply-plan";
import type { PlanContext } from "../types/orchestrator.types";
import { budgetExhausted, inAudit } from "../utils/codex-turn";
import { progress } from "../utils/progress";
import { evidenceBlock } from "../utils/prompt";
import { checkQualityGateDisabled } from "./quality-gate";
import { runStepQualityGate } from "./quality-gate-runner";

class BaselineQualityGateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BaselineQualityGateError";
  }
}

function buildBaselineCoreContext(
  baseCoreContext: string | null,
  baselineFailures: string,
  config: DriftlockConfig
): string {
  return [
    baseCoreContext?.trim(),
    "BASELINE_CONTEXT:",
    evidenceBlock("repo_description", process.cwd()),
    evidenceBlock("baseline_failures", baselineFailures),
    evidenceBlock("enabled_checks", (["build", "lint", "test"] as const).filter(name => config.qualityGate[name].enabled)),
  ]
    .filter(Boolean)
    .join("\n\n");
}

async function checkStartingPoint(
  config: DriftlockConfig, gitContext: GitContext | undefined, options: AuditOptions
) {
  const cwd = options.cwd ?? process.cwd();
  const common = { cwd, auditorName: "baseline" };
  if (!config.runBaselineQualityGate) {
    if (options.focus?.request?.workflow !== "harden") return;
    const { qualityGate } = config;
    const tests = {
      ...qualityGate,
      build: { ...qualityGate.build, enabled: false },
      lint: { ...qualityGate.lint, enabled: false },
    };
    const base = await runStepQualityGate({
      ...common, stepLabel: "before regression test", config: { ...config, qualityGate: tests },
    });
    await assertCleanWorkingTree(cwd, gitContext);
    if (!base.passed) throw new BaselineQualityGateError("Tests already fail before the reproduction.");
    return;
  }
  if (config.qualityGate.step) {
    const focused = await runStepQualityGate({
      ...common, stepLabel: "baseline targeted check", targeted: true, config,
    });
    await assertCleanWorkingTree(cwd, gitContext);
    if (!focused.passed) {
      throw new BaselineQualityGateError(`Targeted check already fails before edits. ${focused.additionalContext ?? ""}`);
    }
  }
  if (checkQualityGateDisabled(config.qualityGate)) {
    progress.log("Baseline quality gate skipped (all quality stages disabled).", "warn");
    return;
  }
  const spinner = progress.start("Running the baseline quality gate.", "accent");
  const result = await runStepQualityGate({
    ...common, stepLabel: "baseline quality gate (build/lint/test before auditors)",
    config, maxAttempts: config.maxValidationRetries || 1,
  });
  await assertCleanWorkingTree(cwd, gitContext);
  if (result.passed) {
    spinner.success("Baseline quality gate passed.");
    return;
  }
  const failure = result.additionalContext || "build/lint/test did not pass";
  spinner.failure(`Baseline quality gate failed: ${failure}`);
  if (result.infrastructure) throw new BaselineQualityGateError(`Baseline quality gate failed: ${failure}`);
  return failure;
}

export async function maybeRunBaselineQualityGate(
  config: DriftlockConfig, context: PlanContext, gitContext: GitContext | undefined,
  options: AuditOptions, session: Session
): Promise<CommittedPlanSummary[]> {
  const failure = await checkStartingPoint(config, gitContext, options);
  if (!failure) return [];
  const repair = config.baselines?.quality;
  if (!repair?.enabled || options.persist || "reviewedPlan" in options || options.focus) {
    throw new BaselineQualityGateError(`Baseline quality gate failed: ${failure}`);
  }

  const cap = repair.maxAttempts || Infinity;
  const baselineConfig = withBaselineAuditor(config, repair);
  let evidence = failure;
  for (let attempt = 1; attempt <= cap; attempt++) {
    if (progress.stopped() || budgetExhausted()) break;
    progress.log(`[baseline] baseline repair attempt ${attempt}`, "warn");
    const baselineContext = {
      ...context, coreContext: buildBaselineCoreContext(context.coreContext ?? null, evidence, config),
    };
    // A failed repair can require a revised action for the same evidence.
    // Keep those attempts independent of ordinary auditor deduplication.
    const outcome = await inAudit("baseline", attempt, () => runSingleAuditor(
      "baseline", baselineConfig, baselineContext, gitContext, options, { ...session, memory: undefined }
    ));
    if (outcome.status === "success") {
      await options.leads?.refresh(options.cwd ?? process.cwd(), outcome.edits);
      progress.log("[baseline] baseline repair completed.", "success");
      return [outcome.committedPlan];
    }
    // The failed candidate is gone. Retesting the original checkout might
    // mask a provider outage behind a flaky green result.
    if (!outcome.failedCheck) throw new BaselineQualityGateError(`Baseline repair stopped: ${outcome.reason}`);
    evidence = `${failure}\nPrevious attempt rolled back after: ${outcome.failedCheck}`;
  }
  throw new BaselineQualityGateError(`Baseline quality gate failed: ${evidence}`);
}
