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
import { enabledChecks, objectives, type Objective } from "../maintenance/objectives";
import { checkWorkflow, workflowInstructions } from "../maintenance/workflows";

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
  const checks = enabledChecks(config);
  return [
    workflowInstructions(focus?.request),
    "Use these host limits for all decisions. Only edit selected paths and, when present, only changedFiles. Never edit exclusions.",
    evidenceBlock("run_policy", {
      auditor, head: options.head, command: options.command, maximumChangeRisk: maxRisk ?? "high", checks, request: focus?.request,
      targetedCheck: config.qualityGate.step ? "configured" : undefined,
      paths: focus?.paths ?? [], changedFiles: focus?.changedFiles, priorityLeads: focus?.priorityLeads,
      base: focus?.base, deletedEvidenceOnly: focus?.deleted && [...focus.deleted.keys()],
      excluded: relativePaths(options.cwd ?? process.cwd(), config.exclude),
    }),
  ].join("\n");
}

function preparePlanning(auditorName: string, config: DriftlockConfig, context: PlanContext, options: PlanningOptions) {
  const { focus, onEvent, onInfo } = options;
  const auditor = config.auditors[auditorName];
  const common = {
    auditorName, auditorPath: auditor.path, workingDirectory: options.cwd ?? process.cwd(),
    excludePaths: config.exclude, turnTimeoutMs: config.turnTimeoutMs, onEvent, onInfo,
  };
  const policy = runPolicy(auditorName, config, options);
  const compact = focus?.request?.workflow !== "harden" && compactReview(config, auditorName);
  const exception = compact ? " (two for an entirely LOW-risk MINOR plan outside security and reliability)" : "";
  const planFormatter = [
    context.planFormatter, policy,
    options.maxRisk && Number.isFinite(remainingCalls()) && [
      `There are ${remainingCalls()} calls left including this one, ${auditor.validators.length} plan review(s) and execution.`,
      `Allow three calls per step${exception}. Prefer one complete, verifiable action. Budget is never evidence of a clean result.`,
    ].join(" "),
    focus?.hints && evidenceBlock("scan_leads", focus.hints),
    options.memory?.prompt(),
  ].filter(Boolean).join("\n\n");
  const checkClean = auditorName === "security" || auditorName === "reliability" ||
    focus?.request?.workflow === "prevent" || !!focus?.priorityLeads?.length;
  return { config, context, options, common, auditor, policy, planFormatter, checkClean };
}

type Planning = ReturnType<typeof preparePlanning>;
type Rejection = { status: "rejected"; reason: string; mixed?: boolean };

async function reviewProposal(plan: ParsedPlan, request: Planning, goals: Objective[]): Promise<PlanDecision | Rejection> {
  const { config, context, common, policy, auditor, checkClean } = request;
  const { auditorName } = common;
  const clean = plan.disposition === "clean";
  if (!clean || checkClean) {
    const evidence = goals.length ? evidenceBlock("requested_findings", goals) : "";
    for (const name of auditor.validators) {
      if (budgetExhausted()) return { status: "deferred", reason: "Session limit reached before plan validation." };
      const validation = await validatePlan({
        ...common, validatorName: name, validatorPath: config.validators[name].path,
        policy: [context.coreContext, policy, evidence].filter(Boolean).join("\n\n"),
        plan, planSchemaPath: config.formatters.plan.schema, validateSchemaPath: context.validateSchemaPath,
        model: resolveValidatorModel(config, auditorName, name),
        reasoning: resolveValidatorReasoning(config, auditorName, name),
      });
      if (validation.verdict !== "approved") {
        return { status: "rejected", reason: `${name} (${validation.verdict}): ${validation.reason}` };
      }
    }
  }
  const { reason, inspected, skipped } = plan;
  return clean ? { status: "noop", reason, inspected, skipped } : { status: "planned", plan };
}

async function assessProposal(
  candidate: unknown, request: Planning, lastAttempt: boolean, mixedRevision: boolean
): Promise<PlanDecision | Rejection> {
  const { config, options, common } = request;
  const { memory, focus, maxRisk } = options;
  const { auditorName, workingDirectory } = common;
  let plan: ParsedPlan;
  let goals: Objective[];
  try {
    plan = checkPlan(candidate, focus, config.exclude, workingDirectory);
    if (maxRisk) assertPlanRisk(plan, maxRisk);
    goals = objectives(plan, focus, config);
    checkWorkflow(plan, focus, config, goals);
    await verifyEvidence(plan, workingDirectory);
  } catch (error) {
    return { status: "rejected", reason: error instanceof Error ? error.message : String(error) };
  }
  const { disposition, inspected, skipped } = plan;
  if (disposition === "blocked" || disposition === "insufficient_evidence") {
    return { status: "blocked", reason: `${disposition}: ${plan.reason}`, inspected, skipped };
  }
  const repeats = memory?.duplicates(plan, auditorName) ?? [];
  if (repeats.length) {
    if (repeats.length === plan.plan.length && !mixedRevision) {
      return { status: "noop", reason: repeats.join(" "), inspected, skipped };
    }
    const reason = repeats.join(" ") + " Remove duplicates and retain only fresh, independently safe actions.";
    if (mixedRevision || lastAttempt) return { status: "blocked", reason, inspected, skipped };
    return { status: "rejected", reason, mixed: true };
  }
  const result = await reviewProposal(plan, request, goals);
  if (result.status === "rejected" && lastAttempt) memory?.record(plan, "rejected", result.reason, undefined, auditorName);
  return result;
}

// A supplied review is revalidated once. Only a concrete proposal defect
// can cause a revision. Operational errors escape to the enclosing session.
export async function planAuditor(
  auditorName: string, config: DriftlockConfig, context: PlanContext, options: PlanningOptions = {}
): Promise<PlanDecision> {
  if (!config.auditors[auditorName]?.enabled) return { status: "failed", reason: `Disabled auditor: ${auditorName}` };
  const supplied = "reviewedPlan" in options;
  const attempts = supplied ? 1 : config.maxPlanRetries + 1;
  const request = preparePlanning(auditorName, config, context, options);
  let revision: PlanRevisionContext | undefined;
  let thread: PlanThread | null = null;
  let mixedRevision = false;
  try {
    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (budgetExhausted()) return revision
        ? { status: "failed", reason: revision.rejectionReason ?? "Plan rejected." }
        : { status: "deferred", reason: "Session limit reached during planning." };
      let candidate = options.reviewedPlan;
      if (!supplied) {
        const generated = await buildPlan({
          ...request.common, coreContext: context.coreContext,
          model: resolveAuditorModel(config, auditorName), reasoning: resolveAuditorReasoning(config, auditorName),
          planFormatter: request.planFormatter, planSchema: context.planSchema, thread, revision,
        });
        thread = generated.thread;
        candidate = generated.plan;
      }
      const result = await assessProposal(candidate, request, attempt === attempts, mixedRevision);
      if (result.status !== "rejected") return result;
      if (result.mixed) mixedRevision = true;
      options.onInfo?.(`[${auditorName}] rejected plan (${attempt}/${attempts}): ${result.reason}`);
      revision = { previousPlan: candidate, rejectionReason: result.reason };
    }
    return { status: "failed", reason: revision?.rejectionReason || "No valid plan" };
  } catch (error) {
    const denied = error instanceof TurnError && error.kind === "denied";
    return { status: denied ? "deferred" : "failed", reason: error instanceof Error ? error.message : String(error) };
  }
}
