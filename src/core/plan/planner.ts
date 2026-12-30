import path from "node:path";
import { readJsonFile, readTextFile } from "../../utils/fs";
import type { DriftlockConfig } from "../config-loader";
import type { PlanContext, ParsedPlan } from "../types/orchestrator.types";
import { budgetExhausted, remainingCalls, TurnError } from "../utils/codex-turn";
import {
  resolveAuditorModel, resolveAuditorReasoning, resolveValidatorModel, resolveValidatorReasoning,
} from "../utils/model-resolver";
import { buildPlan, type PlanRevisionContext, type PlanThread } from "./build-plan";
import { validatePlan } from "./validate-plan";
import { evidenceBlock, relativePaths } from "../utils/prompt";
import { assertPlanRisk, checkPlan, verifyEvidence, type Focus } from "./plan-utils";
import type { SessionMemory } from "./session-memory";

export type PlanDecision =
  | { status: "planned"; plan: ParsedPlan }
  | { status: "noop" | "failed" | "deferred" | "blocked"; reason: string; inspected?: string[]; skipped?: string[] };

export function compactReview(config: DriftlockConfig, auditor: string, plan?: ParsedPlan): boolean {
  const requiresBoth = (name: string) => /^(security|reliability|baseline)$/i.test(name.trim());
  return config.reviewMode === "compact" && !requiresBoth(auditor) &&
    (!plan || plan.plan.every(item => item.risk === "LOW" && item.severity === "MINOR" && !requiresBoth(item.category)));
}

type PlanningOptions = {
  cwd?: string;
  head?: string | null;
  command?: "audit" | "review" | "apply" | "persist";
  memory?: SessionMemory;
  maxRisk?: "low" | "medium" | "high";
  focus?: Focus;
  reviewedPlan?: unknown;
  onEvent?: (event: string) => void;
  onInfo?: (text: string) => void;
};

export function selectAuditors(config: DriftlockConfig, list?: string) {
  const names = list === undefined ? Object.keys(config.auditors).filter(n => config.auditors[n].enabled)
    : [...new Set(list.split(",").map(name => name.trim()).filter(Boolean))];
  const invalid = names.filter(name => !config.auditors[name]?.enabled);
  if (invalid.length) throw new Error(`Unknown or disabled auditor(s): ${invalid.join(", ")}`);
  if (!names.length) throw new Error("No auditors selected or enabled.");
  return names;
}

export async function createPlanContext(config: DriftlockConfig): Promise<PlanContext> {
  const assets = path.resolve(__dirname, "../../../assets");
  const validateSchemaPath = path.join(assets, "schemas/validate-plan.schema.json");
  const { plan, executeStep } = config.formatters;
  return {
    planFormatter: await readTextFile(plan.path),
    planSchema: await readJsonFile(plan.schema),
    validateSchemaPath,
    executeFormatterPath: executeStep.path,
    executeRegressionFormatterPath: executeStep.fixRegressionPath ?? executeStep.path,
    executeSchemaPath: executeStep.schema,
    validateStepSchemaPath: validateSchemaPath,
    coreContext: await readTextFile(path.join(assets, "context/driftlock-core.md")),
  };
}

export function runPolicy(auditor: string, config: DriftlockConfig, options: PlanningOptions): string {
  const { focus, maxRisk } = options;
  const checks = (["build", "lint", "test"] as const).filter(name => config.qualityGate[name].enabled);
  return [
    "Use these host limits for all decisions. Only edit selected paths and, when present, only changedFiles. Never edit exclusions.",
    evidenceBlock("run_policy", {
      auditor, head: options.head, command: options.command, maximumChangeRisk: maxRisk ?? "high", checks,
      targetedCheck: config.qualityGate.step ? "configured" : undefined,
      paths: focus?.paths ?? [], changedFiles: focus?.changedFiles, priorityLeads: focus?.priorityLeads,
      excluded: relativePaths(options.cwd ?? process.cwd(), config.exclude),
    }),
  ].join("\n");
}

// Validate supplied approvals exactly once. Only a concrete proposal defect
// can cause a revision. Operational errors escape to the enclosing session.
export async function planAuditor(
  auditorName: string,
  config: DriftlockConfig,
  context: PlanContext,
  options: PlanningOptions = {}
): Promise<PlanDecision> {
  const { focus, memory, onEvent, onInfo } = options;
  const auditor = config.auditors[auditorName];
  if (!auditor?.enabled) return { status: "failed", reason: `Disabled auditor: ${auditorName}` };
  const supplied = "reviewedPlan" in options;
  const attempts = supplied ? 1 : config.maxPlanRetries + 1;
  const common = { auditorName, workingDirectory: options.cwd ?? process.cwd(), excludePaths: config.exclude,
    turnTimeoutMs: config.turnTimeoutMs, onEvent, onInfo };
  const policy = runPolicy(auditorName, config, options);
  const planFormatter = [
    context.planFormatter, policy,
    options.maxRisk && Number.isFinite(remainingCalls()) &&
      `There are ${remainingCalls()} calls left including this one, ${auditor.validators.length} plan review(s) and execution. Allow three calls per step${
        compactReview(config, auditorName) ? " (two for an entirely LOW-risk MINOR plan outside security and reliability)" : ""
      }. Prefer one complete, verifiable action. Budget is never evidence of a clean result.`,
    focus?.hints && evidenceBlock("scan_leads", focus.hints),
    memory?.prompt(),
  ].filter(Boolean).join("\n\n");
  let revision: PlanRevisionContext | undefined;
  let thread: PlanThread | null = null;
  let mixedRevision = false;
  try {
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (budgetExhausted()) return revision
        ? { status: "failed", reason: revision.rejectionReason ?? "Plan rejected." }
        : { status: "deferred", reason: "Session limit reached during planning." };
      let candidate = options.reviewedPlan;
      if (!supplied) {
        const generated = await buildPlan({
          ...common, auditorPath: auditor.path, coreContext: context.coreContext,
          model: resolveAuditorModel(config, auditorName),
          reasoning: resolveAuditorReasoning(config, auditorName),
          planFormatter, planSchema: context.planSchema, thread, revision,
        });
        thread = generated.thread;
        candidate = generated.plan;
      }

      let reason = "";
      let plan: ParsedPlan | undefined;
      try {
        plan = checkPlan(candidate, focus, config.exclude, common.workingDirectory);
        if (options.maxRisk) assertPlanRisk(plan, options.maxRisk);
        await verifyEvidence(plan, common.workingDirectory);
      } catch (error) {
        reason = error instanceof Error ? error.message : String(error);
      }
      if (plan && !reason) {
        const { disposition, inspected, skipped } = plan;
        if (disposition === "blocked" || disposition === "insufficient_evidence") {
          return { status: "blocked", reason: `${disposition}: ${plan.reason}`, inspected, skipped };
        }
        const repeats = memory?.duplicates(plan, auditorName) ?? [];
        if (repeats.length) {
          if (repeats.length === plan.plan.length && !mixedRevision) {
            return { status: "noop", reason: repeats.join(" "), inspected, skipped };
          }
          reason = repeats.join(" ") + " Remove duplicates and retain only fresh, independently safe actions.";
          if (mixedRevision || attempt + 1 === attempts) return { status: "blocked", reason, inspected, skipped };
          mixedRevision = true;
        }
        const clean = disposition === "clean";
        const checkClean = auditorName === "security" || auditorName === "reliability" || focus?.priorityLeads?.length;
        if (!reason && (!clean || checkClean)) {
          for (const name of auditor.validators) {
            if (budgetExhausted()) return { status: "deferred", reason: "Session limit reached before plan validation." };
            const validation = await validatePlan({
              ...common, validatorName: name, validatorPath: config.validators[name].path,
              policy: [context.coreContext, policy].filter(Boolean).join("\n\n"),
              auditorPath: auditor.path, plan: candidate, planSchemaPath: config.formatters.plan.schema,
              validateSchemaPath: context.validateSchemaPath,
              model: resolveValidatorModel(config, auditorName, name),
              reasoning: resolveValidatorReasoning(config, auditorName, name),
            });
            if (validation.verdict !== "approved") {
              reason = `${name} (${validation.verdict}): ${validation.reason}`;
              break;
            }
          }
        }
        if (!reason) return clean ? { status: "noop", reason: plan.reason, inspected, skipped } : { status: "planned", plan };
        if (attempt + 1 === attempts) memory?.record(plan, "rejected", reason, undefined, auditorName);
      }
      onInfo?.(`[${auditorName}] rejected plan (${attempt + 1}/${attempts}): ${reason}`);
      revision = { previousPlan: candidate, rejectionReason: reason };
    }
    return { status: "failed", reason: revision?.rejectionReason || "No valid plan" };
  } catch (error) {
    const denied = error instanceof TurnError && error.kind === "denied";
    return { status: denied ? "deferred" : "failed", reason: error instanceof Error ? error.message : String(error) };
  }
}
