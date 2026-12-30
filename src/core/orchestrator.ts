import type { DriftlockConfig } from "./config-loader";
import type { GitContext } from "./git/git-manager";
import type { Campaign } from "./maintenance/campaign";
import { ChangeHistory } from "./maintenance/history";
import { OutcomeTracker, type Outcome, type OutcomeCounts } from "./maintenance/outcomes";
import { runSingleAuditor, type Session, type AuditorOutcome } from "./plan/apply-plan";
import type { LeadQueue } from "./plan/leads";
import type { Focus } from "./plan/plan-utils";
import { createPlanContext } from "./plan/planner";
import { SessionMemory } from "./plan/session-memory";
import { maybeRunBaselineQualityGate } from "./quality/baseline";
import { budgetExhausted, budgetStop, inAudit, type BudgetStop } from "./utils/codex-turn";
import { progress } from "./utils/progress";
export { ThreadAttemptTracker } from "./utils/thread-tracker";

export type AuditOptions = {
  campaign?: Campaign;
  cwd?: string;
  persist?: boolean;
  onProgress?: (round: number, auditor: string, commits: number) => void;
  rounds?: number;
  maxCommits?: number;
  maxRisk?: "low" | "medium" | "high";
  focus?: Focus;
  leads?: LeadQueue;
  reviewedPlan?: unknown;
};

export type CommittedPlanSummary = {
  auditorName: string;
  planName: string | null;
  commitMessage: string;
  actions: string[];
  commit?: string;
  tree?: string;
  checks?: string[];
  pass?: number;
  outcome?: Outcome;
};

export type AuditLoopResult = {
  exitReason: "user_exit" | "no_more_plans" | "incomplete_coverage" | "campaign_complete" | "failed" | "round_limit" | "commit_limit" | "insufficient_turns" | BudgetStop;
  failures: string[];
  committedPlans: CommittedPlanSummary[];
  notes: Map<string, string>;
  coverage: Map<string, string>;
  rounds: number;
  rejections: number;
  rejectedIssues?: string[];
  net?: OutcomeCounts;
};

// Keep partial progress available to the CLI even if a Git or baseline check throws.
export function createAuditResult(): AuditLoopResult {
  return { exitReason: "failed", failures: [], committedPlans: [], notes: new Map(), coverage: new Map(), rounds: 0, rejections: 0 };
}

type Stop = AuditLoopResult["exitReason"];

function schedule(options: AuditOptions) {
  const saved = "reviewedPlan" in options;
  const persistent = !!options.persist && !saved;
  const rounds = persistent ? Infinity : saved ? 1 : options.rounds ?? 1;
  return { persistent, rounds, commitLimit: options.maxCommits ?? Infinity };
}

async function recordCommit(
  name: string, outcome: Extract<AuditorOutcome, { status: "success" }>, result: AuditLoopResult,
  options: AuditOptions, session: Session, gitContext?: GitContext
) {
  const { committedPlans, notes, rounds } = result;
  const { leads, cwd = process.cwd(), campaign } = options;
  committedPlans.push({ ...outcome.committedPlan, pass: rounds });
  result.net = session.tracker.net;
  if (campaign && gitContext) await campaign.checkpoint(cwd, gitContext, outcome.committedPlan);
  if (outcome.skipped.length) notes.set(name, outcome.skipped.join(" · "));
  else notes.delete(name);
  if (leads) {
    leads.observe(name, outcome.inspected);
    await leads.refresh(cwd, outcome.edits);
  }
}

function recordStop(
  name: string, outcome: Exclude<AuditorOutcome, { status: "success" }>, result: AuditLoopResult, campaign?: Campaign
): Stop | undefined {
  result.notes.set(name, outcome.reason);
  if (outcome.status === "deferred") return budgetStop() ?? "insufficient_turns";
  if (campaign || outcome.status === "failed") {
    result.failures.push(name);
    if (campaign || budgetExhausted()) return "failed";
  }
}

export async function runAuditLoop(
  auditors: string[],
  config: DriftlockConfig,
  gitContext?: GitContext,
  options: AuditOptions = {},
  result = createAuditResult()
): Promise<AuditLoopResult> {
  const { persistent, rounds, commitLimit } = schedule(options);
  const { campaign, leads, cwd = process.cwd() } = options;
  if (!campaign) leads?.assign(auditors);
  const { failures, committedPlans } = result;
  const session: Session = {
    memory: new SessionMemory(),
    history: new ChangeHistory(),
    tracker: new OutcomeTracker(cwd, config.exclude),
  };
  await campaign?.restore(cwd, session.history, session.tracker);
  const context = await createPlanContext(config);
  committedPlans.push(...await maybeRunBaselineQualityGate(config, context, gitContext, options, session));
  result.net = session.tracker.net;

  const pending = () => auditors.reduce((n, name) => n + (leads?.priorityRemaining(name) ?? 0), 0);
  function limit(): Stop | undefined {
    if (progress.stopped()) return "user_exit";
    if (campaign?.done) return "campaign_complete";
    if (committedPlans.length >= commitLimit) return "commit_limit";
  }

  async function runAuditor(name: string, round: number): Promise<Stop | undefined> {
    result.rounds = round;
    options.onProgress?.(round, name, committedPlans.length);
    progress.log(`Round ${round}${persistent ? "" : "/" + rounds} · ${name}`);
    const stage = campaign?.focus(options.focus ?? { paths: [] });
    const focus = leads?.focus(name, stage) ?? stage ?? options.focus;
    const outcome = await inAudit(name, round, () => runSingleAuditor(name, config, context, gitContext, { ...options, focus }, session));
    result.rejections = session.memory?.rejections ?? 0;
    result.rejectedIssues = [...session.memory?.rejectedObjectives ?? []];
    if (outcome.status === "success") await recordCommit(name, outcome, result, options, session, gitContext);
    if (leads) for (const auditor of auditors) result.coverage.set(auditor, leads.summary(auditor));
    if (outcome.status !== "success") {
      const requested = focus?.request?.issue && outcome.status === "no-plan";
      return recordStop(name, requested ? { ...outcome, status: "failed" } : outcome, result, campaign);
    }
  }

  async function runPass(round: number, priorityOnly: boolean): Promise<Stop | undefined> {
    for (const name of auditors) {
      const before = limit() ?? budgetStop();
      if (before) return before;
      // Other specialists can continue after a failure and safe rollback.
      if (persistent && failures.includes(name)) continue;
      if (priorityOnly && !leads?.priorityRemaining(name)) continue;
      const after = await runAuditor(name, round) ?? limit();
      if (after) return after;
    }
    if (!persistent && failures.length) return "failed";
  }

  async function run(): Promise<Stop> {
    let priorityOnly = false;
    for (let round = 1; round <= rounds; round++) {
      const before = committedPlans.length;
      const waiting = pending();
      const stop = await runPass(round, priorityOnly);
      if (stop) return stop;
      priorityOnly = committedPlans.length === before;
      if (!priorityOnly) continue;
      const remaining = pending();
      if (!remaining) return "no_more_plans";
      if (remaining >= waiting || round === rounds) return "incomplete_coverage";
    }
    return pending() ? "incomplete_coverage" : "round_limit";
  }

  const reason = await run();
  result.exitReason = failures.length && reason !== "user_exit" ? "failed" : reason;
  return result;
}
