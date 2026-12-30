import path from "node:path";
import os from "node:os";
import { mkdtemp } from "node:fs/promises";
import { loadConfig, type DriftlockConfig } from "../../core/config-loader";
import { runAuditLoop, createAuditResult, type AuditOptions, type AuditLoopResult } from "../../core/orchestrator";
import { assertPlanRisk } from "../../core/plan/plan-utils";
import { selectAuditors } from "../../core/plan/planner";
import { TurnBudget, type RunLimits } from "../../core/utils/codex-turn";
import { closeAccount } from "../../core/utils/codex-limits";
import { checkModels } from "../../core/utils/model-check";
import { tui } from "../tui";
import { withProgress } from "../../core/utils/progress";
import {
  assertCleanWorkingTree, ensureDriftlockBranch, resumeDriftlockBranch, restoreBranch, pushBranch, openPullRequest,
  type GitContext,
} from "../../core/git/git-manager";
import { summarizePullRequest } from "../../core/git/pull-request-summary";
import { resolvePullRequestModel, resolvePullRequestReasoning } from "../../core/utils/model-resolver";
import { prepareFocus, readReviewedPlan, readReviewReport } from "./review";
import { formatDigest, saveDigest } from "./persist";
import { summarizeObjectives, summarizeOutcome } from "../../core/maintenance/outcomes";
import { recordRun } from "../../core/maintenance/record-run";
import { checkWorkflow, selectedAuditors, type Workflow } from "../../core/maintenance/workflows";

export type AuditCommandOptions = AuditOptions & RunLimits & {
  workflow?: Exclude<Workflow, "prevent">;
  issue?: string;
  worktree?: boolean;
  debug?: boolean;
  pr?: boolean;
  path?: string[];
  since?: string;
  maxTurns?: number;
  report?: string;
};

export async function runAuditCommand(list?: string, options: AuditCommandOptions = {}): Promise<void> {
  const started = Date.now();
  const { persist, reserve, deadline, maxTokens } = options;
  const report = options.report === undefined ? undefined : await readReviewReport(options.report);
  const local = persist || options.workflow || options.issue || report?.workflow || report?.issue;
  const config = await loadConfig({ pullRequest: options.pr ?? (local ? false : undefined) });
  let auditors = selectAuditors(config, list);
  const cwd = process.cwd();
  await assertCleanWorkingTree(cwd);
  const runOptions: AuditOptions = {
    persist, rounds: options.rounds, maxCommits: options.maxCommits, maxRisk: options.maxRisk,
  };
  let expectedHead: string | null = null;
  if (report) {
    if (auditors.length !== 1) throw new Error("Choose one auditor to apply.");
    const saved = await readReviewedPlan(report, auditors[0], config.exclude);
    assertPlanRisk(saved.reviewedPlan, report.workflow === "clean" ? "low" : options.maxRisk);
    checkWorkflow(saved.reviewedPlan, saved.focus, config);
    runOptions.reviewedPlan = saved.reviewedPlan;
    runOptions.focus = saved.focus;
    runOptions.leads = saved.leads;
    expectedHead = saved.head;
  } else {
    const { scope, focus, empty, leads } = await prepareFocus({ ...options, exclude: config.exclude });
    auditors = selectedAuditors(auditors, list !== undefined, focus, leads?.order.bind(leads));
    if (empty) {
      console.log("No files in scope. No branch created or Codex calls made.");
      return;
    }
    if (options.path || options.since !== undefined || focus.request) runOptions.focus = focus;
    runOptions.leads = leads;
    expectedHead = scope.head;
  }
  const request = runOptions.focus?.request;
  if (request?.workflow === "clean") runOptions.maxRisk = "low";
  if (request?.workflow === "harden" && !config.qualityGate.test.enabled) {
    throw new Error("Harden needs an enabled test command to prove the regression and the fix.");
  }
  if (request?.issue) runOptions.maxCommits = 1;

  const budget = new TurnBudget(options.maxTurns ?? 60, { reserve, deadline, maxTokens });
  return executeAudit({ config, options, runOptions, auditors, started, budget, expectedHead });
}

type Session = {
  config: DriftlockConfig; options: AuditCommandOptions; runOptions: AuditOptions; auditors: string[];
  started: number; budget: TurnBudget; expectedHead: string | null;
};

async function display(session: Session) {
  const { options, auditors, config, budget } = session;
  const { persist, deadline, reserve, maxTokens } = options;

  if (options.debug) {
    const log = path.join(await mkdtemp(path.join(os.tmpdir(), "driftlock-")), "audit.log");
    tui.enableDebugLogFile(log);
    tui.logLeft(`Debug log: ${log}`);
  }
  tui.setTitle(persist ? "Driftlock Persist" : "Driftlock " + (options.workflow ?? "Audit"));
  tui.setHeaderInfo(`${auditors.join(", ")} · ${budget.maxTurns} turns · ${config.pullRequest.enabled ? "PR" : "local"}`);
  if (persist) {
    const controls = [
      config.pullRequest.enabled ? "PR enabled" : "Local only",
      deadline && `Until ${new Date(deadline).toLocaleString()}`,
      reserve && `${reserve}% reserve`, maxTokens && `${maxTokens} tokens`,
      options.maxCommits && `${options.maxCommits} commits`,
    ].filter(Boolean).join(" · ");
    tui.setFooterInfo(`q to stop after this auditor · ${controls}`);
    tui.logLeft(`Persist · ${auditors.join(", ")} · ${budget.maxTurns} turns · ${controls}`);
  }
}

export function executeAudit(session: Session) {
  return withProgress({
    log: tui.logLeft, detail: tui.logRight, stopped: tui.isExitRequested,
    start: (message, kind) => tui.logLeft(message, kind).withSpinner("dots"),
  }, () => runSession(session));
}

async function prepareBudget(session: Session, outcome: AuditLoopResult) {
  const { options, runOptions, budget, started, auditors } = session;
  if (!options.persist) return true;
  await budget.checkReserve();
  if (budget.stopReason) {
    closeAccount(budget);
    outcome.exitReason = budget.stopReason;
    console.log(formatDigest(outcome, budget, started, auditors, {}));
    if (budget.usageError) process.exitCode = 1;
    return false;
  }
  runOptions.onProgress = (round, name, commits) => {
    tui.setHeaderInfo(`Pass ${round} · ${name} · ${commits} commits · ${budget.turns}/${budget.maxTurns} turns`);
  };
  return true;
}

async function prepareCheckout(session: Session) {
  const cwd = process.cwd();
  const { campaign } = session.runOptions;
  if (campaign?.saved && campaign.tip) {
    return resumeDriftlockBranch(cwd, campaign.saved.branch, campaign.saved.base, campaign.tip);
  }
  return ensureDriftlockBranch(cwd, session.options.worktree);
}

async function runOnBranch(session: Session, ctx: GitContext, outcome: AuditLoopResult) {
  const { config, auditors, options, runOptions, expectedHead, budget } = session;
  const cwd = process.cwd();
  if (expectedHead && ctx.originalHead !== expectedHead) throw new Error("HEAD changed during setup.");
  if (runOptions.campaign?.saved) {
    await assertCleanWorkingTree(cwd, ctx);
    const refreshed = await prepareFocus({ path: options.path, workflow: "refactor", exclude: config.exclude });
    runOptions.focus = refreshed.focus;
    runOptions.leads = refreshed.leads;
  }
  const checkout = ctx.worktree;
  const activeConfig = checkout ? {
    ...config, exclude: config.exclude.map(file => path.resolve(checkout, path.relative(cwd, file))),
  } : config;
  await budget.run(() => runAuditLoop(auditors, activeConfig, ctx, { ...runOptions, cwd: checkout ?? cwd }, outcome));
}

async function restore(ctx: GitContext, outcome: AuditLoopResult) {
  try {
    await restoreBranch(ctx, process.cwd());
  } catch (error) {
    process.exitCode = 1;
    const message = `Could not restore checkout. Inspect ${ctx.worktree ?? ctx.branch} before continuing. ${error}`;
    outcome.exitReason = "failed";
    outcome.notes.set("Checkout", message);
    tui.logLeft(message, "error");
  } finally {
    tui.shutdown();
    await tui.disableDebugLogFile();
  }
}

async function runSession(session: Session) {
  const { config, auditors, runOptions, options, budget } = session;
  const { campaign } = runOptions;
  const outcome = createAuditResult();
  if (!await prepareBudget(session, outcome)) return;
  let ctx: GitContext = {};
  tui.init();
  try {
    await display(session);
    const mode = options.persist ? "persist" : options.report ? "apply" : "audit";
    await checkModels(budget, config, auditors, mode, msg => tui.logLeft(msg, "warn"), !runOptions.focus);
    if (budget.stopReason) outcome.exitReason = budget.stopReason;
    else {
      ctx = await prepareCheckout(session);
      await runOnBranch(session, ctx, outcome);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    outcome.notes.set("Session", message);
    tui.logLeft(message, "error");
    process.exitCode = 1;
  } finally {
    closeAccount(budget);
    await restore(ctx, outcome);
  }

  await recordHistory(session, ctx, outcome);
  if (options.persist) await reportPersist(session, ctx, outcome);
  else reportAudit(budget, ctx, outcome);
  setExitStatus(outcome, !!options.persist);
  if (campaign && !campaign.done) {
    if (campaign.tip && ctx.branch) console.log(`Continue with driftlock refactor --resume ${ctx.branch}${config.pullRequest.enabled ? " --pr" : ""}`);
    return;
  }
  if (config.pullRequest.enabled && !process.exitCode && outcome.exitReason !== "user_exit" && outcome.committedPlans.length) {
    await publish(session, ctx, outcome);
  }
}

async function recordHistory({ runOptions, budget, config }: Session, ctx: GitContext, outcome: AuditLoopResult) {
  if (!ctx.branch || !runOptions.leads || (!outcome.committedPlans.length && !budget.turns)) return;
  try {
    await recordRun(process.cwd(), runOptions.leads.scope, config.exclude, outcome, budget);
  } catch (error) {
    console.error(`Could not record local maintenance history. ${error}`);
  }
}

async function reportPersist({ budget, auditors, started }: Session, ctx: GitContext, outcome: AuditLoopResult) {
  const digest = formatDigest(outcome, budget, started, auditors, ctx);
  console.log(digest);
  if (!ctx.branch) return;
  try {
    const file = await saveDigest(process.cwd(), ctx.branch, digest, outcome, budget, started);
    console.log(`Digest saved to ${file}`);
  } catch (error) {
    console.error(`Could not save digest. ${error}`);
  }
}

function reportAudit(budget: TurnBudget, ctx: GitContext, outcome: AuditLoopResult) {
  const { committedPlans, exitReason } = outcome;
  const commits = committedPlans.length === 1 ? "1 commit" : `${committedPlans.length} commits`;
  console.log(`Driftlock · ${exitReason} · ${commits} · ${budget.turns}/${budget.maxTurns} turns · ${budget.inputTokens} in / ${budget.outputTokens} out`);
  if (outcome.net) console.log(`Net findings  ${summarizeOutcome(outcome.net)}`);
  for (const plan of committedPlans) {
    if (!plan.outcome) continue;
    for (const goal of summarizeObjectives(plan.outcome)) console.log(`  ${plan.commit?.slice(0, 10) ?? ""}  ${goal}`);
  }
  if (committedPlans.length) console.log(`Review changes with git show ${ctx.branch} or git diff ${ctx.originalHead}..${ctx.branch}`);
}

function setExitStatus({ exitReason, failures }: AuditLoopResult, persist: boolean) {
  if (exitReason === "user_exit" && tui.getExitReason() !== "q") {
    process.exitCode = tui.getExitReason() === "SIGTERM" ? 143 : 130;
  }
  const failed = ["failed", "incomplete_coverage", "usage_unavailable"].includes(exitReason);
  const short = !persist && ["turn_limit", "insufficient_turns"].includes(exitReason);
  if (failures.length) console.error(`Failed auditors: ${failures.join(", ")}`);
  if (failed || short || failures.length) process.exitCode = 1;
}

async function publish(session: Session, ctx: GitContext, outcome: AuditLoopResult) {
  const { config, budget, options: { persist } } = session;
  const { committedPlans } = outcome;
  const cwd = process.cwd();
  if (!ctx.originalBranch) throw new Error("No base branch for the PR. Commits remain local.");

  // A persist run can end at the exact time or usage limit. Publish the
  // verified commit list without needing an extra Codex call.
  if (persist || budget.exhausted || session.runOptions.campaign) {
    if (!(await pushBranch(ctx, cwd))) throw new Error("Push failed. Commits remain local.");
    await openPullRequest(ctx, cwd, {
      title: `Driftlock · ${committedPlans.length} improvements`,
      body: session.runOptions.campaign
        ? session.runOptions.campaign.spec.milestones.map(item => `- ${item.objective}`).join("\n")
        : committedPlans.map(plan => `- ${plan.commitMessage}`).join("\n"),
      baseBranch: ctx.originalBranch,
    });
    return;
  }
  const summary = await budget.run(() => summarizePullRequest({
    model: resolvePullRequestModel(config),
    reasoning: resolvePullRequestReasoning(config),
    workingDirectory: cwd,
    formatterPath: config.pullRequest.formatter.path,
    schemaPath: config.pullRequest.formatter.schema,
    turnTimeoutMs: config.turnTimeoutMs,
    branch: ctx.branch,
    baseBranch: ctx.originalBranch,
    committedPlans,
    onInfo: console.log,
  }));
  if (!summary) throw new Error("PR summary failed. Commits remain local.");
  if (!(await pushBranch(ctx, cwd))) throw new Error("Push failed. Commits remain local.");
  console.log(`Including PR summary · ${budget.turns}/${budget.maxTurns} turns · ${budget.inputTokens} in / ${budget.outputTokens} out`);
  await openPullRequest(ctx, cwd, { ...summary, baseBranch: ctx.originalBranch });
}
