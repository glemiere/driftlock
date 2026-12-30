import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DriftlockConfig } from "../config-loader";
import { buildCommitMessage } from "../git/commit-message";
import {
  assertChangesInScope, assertCleanWorkingTree, commitPlanChanges, type ChangeScope, type GitContext,
} from "../git/git-manager";
import { rollbackWorkingTree } from "../git/rollback";
import { Reversal, type ChangeHistory } from "../maintenance/history";
import { enabledChecks, objectives } from "../maintenance/objectives";
import type { OutcomeTracker } from "../maintenance/outcomes";
import { Reproduction } from "../maintenance/reproduction";
import { regressionTest } from "../maintenance/workflows";
import type { AuditOptions, CommittedPlanSummary } from "../orchestrator";
import { createTestFailureCondenser } from "../quality/quality-gate-runner";
import { executePlanItem, type StepRuntime } from "../step/pipeline";
import type { ParsedPlan, PlanContext } from "../types/orchestrator.types";
import { budgetExhausted, remainingCalls, TurnError } from "../utils/codex-turn";
import { progress } from "../utils/progress";
import { compactReview, planAuditor, runPolicy } from "./planner";
import type { SessionMemory } from "./session-memory";

export type Session = { memory?: SessionMemory; history: ChangeHistory; tracker: OutcomeTracker };
export type AuditorOutcome =
  | { status: "success"; committedPlan: CommittedPlanSummary; edits: string[]; inspected: string[]; skipped: string[] }
  | { status: "no-plan" | "failed" | "deferred"; reason: string; failedCheck?: string };

type Work = { plan: ParsedPlan; runtime: StepRuntime; session: Session; options: AuditOptions };

async function rollback(runtime: StepRuntime) {
  const { cwd, auditorName, scope } = runtime;
  const spinner = progress.start(`[${auditorName}] rolling back plan changes.`, "warn");
  try {
    await rollbackWorkingTree(cwd, scope);
    spinner.success(`[${auditorName}] rolled back plan changes.`);
  } catch (error) {
    spinner.failure(`[${auditorName}] rollback failed: ${error}`);
    throw error;
  }
}

async function recover({ plan, runtime, session }: Work, error: unknown): Promise<AuditorOutcome> {
  const reason = error instanceof Error ? error.message : String(error);
  if (error instanceof TurnError && error.kind === "denied" && !runtime.previousSteps.length &&
    (await assertChangesInScope(runtime.cwd, runtime.scope)).size === 0) {
    return { status: "deferred", reason };
  }
  try {
    await rollback(runtime);
  } catch (rollbackError) {
    throw new Error(`${reason}. Scoped rollback refused: ${rollbackError}`);
  }
  const detail = `Rolled back ${plan.name} — ${reason}`;
  // The host still checks objectives after the last permitted model turn.
  // A completed, rejected candidate is evidence even at the exact limit.
  if (!(error instanceof TurnError) && (!budgetExhausted() || runtime.remainingSteps === 0)) {
    session.memory?.record(plan, "rejected", detail, undefined, runtime.auditorName);
  }
  if (error instanceof Reversal) return { status: "no-plan", reason: detail };
  return { status: "failed", reason: detail, failedCheck: error instanceof TurnError ? undefined : runtime.failedCheck };
}

async function verifyPlan({ plan, runtime, session, options }: Work) {
  for (const item of plan.plan) {
    if (!await executePlanItem(item, runtime)) throw new Error(runtime.failure || "Required plan step did not pass.");
  }
  const { approvedBase, approvedTree, approvedFiles = [] } = runtime.scope;
  if (!approvedBase || !approvedTree || runtime.remainingSteps !== 0) throw new Error("Missing final candidate or parent approval.");
  const goals = objectives(plan, options.focus, runtime.config);
  const measurement = await session.tracker.measure(approvedBase, approvedTree, approvedFiles, options.focus, goals);
  return { tree: approvedTree, edits: approvedFiles, measurement };
}

async function commit(work: Work, approved: Awaited<ReturnType<typeof verifyPlan>>): Promise<AuditorOutcome> {
  const { runtime, plan, session } = work;
  const { auditorName, scope } = runtime;
  const { tree, edits, measurement } = approved;
  const actions = plan.plan.map(item => item.action);
  const commitMessage = buildCommitMessage({ auditorName, planName: plan.name, actions });
  const committed = await commitPlanChanges(commitMessage, runtime.cwd, scope);
  if (committed !== true) {
    const reason = committed === "repeated" ? "Would recreate an earlier tree in this session." : "No changes to commit.";
    if (committed === "repeated") await rollback(runtime);
    session.memory?.record(plan, "rejected", reason, undefined, auditorName);
    progress.log(`[${auditorName}] ${reason}`, "warn");
    return { status: "no-plan", reason };
  }
  const commit = scope.gitContext?.expectedHead;
  session.history.committed(tree);
  measurement.committed(commit);
  session.memory?.record(plan, "committed", undefined, edits, auditorName);
  progress.log(`[${auditorName}] plan committed: ${commitMessage}`, "success");
  const committedPlan = {
    auditorName, planName: plan.name, commitMessage, actions, commit, tree,
    checks: enabledChecks(runtime.config), outcome: measurement.outcome,
  };
  return { status: "success", committedPlan, edits, inspected: plan.inspected, skipped: plan.skipped };
}

async function apply(work: Work): Promise<AuditorOutcome> {
  const { runtime } = work;
  await assertCleanWorkingTree(runtime.cwd, runtime.scope.gitContext);
  const artifacts = await fs.mkdtemp(path.join(os.tmpdir(), "driftlock-qg-"));
  try {
    runtime.additionalDirectories = [artifacts];
    runtime.onCondenseTestFailure = createTestFailureCondenser(artifacts);
    let verified;
    try {
      verified = await verifyPlan(work);
    } catch (error) {
      return await recover(work, error);
    }
    // Once commit starts a hook may have changed HEAD. Keep the branch for
    // inspection. A commit error must never enter the rollback path above.
    return await commit(work, verified);
  } finally {
    await fs.rm(artifacts, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function runSingleAuditor(
  auditorName: string, config: DriftlockConfig, context: PlanContext, gitContext: GitContext | undefined,
  options: AuditOptions, session: Session
): Promise<AuditorOutcome> {
  const policy = {
    ...options, maxRisk: options.maxRisk ?? "medium", head: gitContext?.expectedHead,
    command: options.persist ? "persist" as const : "reviewedPlan" in options ? "apply" as const : "audit" as const,
  };
  const decision = await planAuditor(auditorName, config, context, {
    ...policy, memory: session.memory, onEvent: progress.detail, onInfo: progress.log,
  });
  if (decision.status !== "planned") {
    if (decision.inspected) options.leads?.observe(auditorName, decision.inspected);
    progress.log(`[${auditorName}] ${decision.reason}`, decision.status === "noop" ? "success" : "error");
    const reason = [decision.reason, ...(decision.skipped ?? [])].join(" · ");
    return { status: decision.status === "noop" ? "no-plan" : decision.status === "blocked" ? "failed" : decision.status, reason };
  }
  const { plan } = decision;
  const remainingSteps = plan.plan.reduce((sum, item) => sum + item.steps.length, 0);
  const harden = options.focus?.request?.workflow === "harden";
  const compact = !harden && compactReview(config, auditorName, plan);
  const required = remainingSteps * (compact ? 2 : 3);
  if (budgetExhausted() || remainingCalls() < required) {
    const reason = `Deferred ${plan.name}. Editing and verification require at least ${required} more calls.`;
    progress.log(reason, "warn");
    return { status: "deferred", reason };
  }
  progress.log(`[${auditorName}] ${plan.name}\n${JSON.stringify(plan.plan, null, 2)}`, "success");
  const scope: ChangeScope = {
    allowedPaths: plan.plan.flatMap(item => item.filesInvolved), excludePaths: config.exclude, seenTrees: session.history.trees, gitContext,
  };
  const runtime: StepRuntime = {
    auditorName, config, scope, cwd: options.cwd ?? process.cwd(), history: session.history,
    reproduction: harden ? new Reproduction(regressionTest(plan)) : undefined,
    context: { ...context, coreContext: [context.coreContext, runPolicy(auditorName, config, policy)].join("\n") },
    remainingSteps, compact, previousSteps: [],
  };
  return apply({ plan, runtime, session, options });
}
