import path from "node:path";
import os from "node:os";
import { mkdtemp } from "node:fs/promises";
import { loadConfig } from "../../core/config-loader";
import { runAuditLoop, createAuditResult, type AuditOptions } from "../../core/orchestrator";
import { assertPlanRisk } from "../../core/plan/plan-utils";
import { selectAuditors } from "../../core/plan/planner";
import { TurnBudget, type RunLimits } from "../../core/utils/codex-turn";
import { closeAccount } from "../../core/utils/codex-limits";
import { checkModels } from "../../core/utils/model-check";
import { tui } from "../tui";
import {
  assertCleanWorkingTree, ensureDriftlockBranch, restoreBranch, pushBranch, openPullRequest,
  type GitContext,
} from "../../core/git/git-manager";
import { summarizePullRequest } from "../../core/git/pull-request-summary";
import { resolvePullRequestModel, resolvePullRequestReasoning } from "../../core/utils/model-resolver";
import { prepareFocus, readReviewedPlan } from "./review";
import { formatDigest, saveDigest } from "./persist";

type AuditCommandOptions = AuditOptions & RunLimits & {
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
  const config = await loadConfig({ pullRequest: options.pr ?? (persist ? false : undefined) });
  const auditors = selectAuditors(config, list);
  const cwd = process.cwd();
  await assertCleanWorkingTree(cwd);
  const runOptions: AuditOptions = {
    persist, rounds: options.rounds, maxCommits: options.maxCommits, maxRisk: options.maxRisk,
  };
  let expectedHead: string | null = null;
  if (options.report !== undefined) {
    if (auditors.length !== 1) throw new Error("Choose one auditor to apply.");
    const saved = await readReviewedPlan(options.report, auditors[0], config.exclude);
    assertPlanRisk(saved.reviewedPlan, options.maxRisk);
    runOptions.reviewedPlan = saved.reviewedPlan;
    runOptions.focus = saved.focus;
    expectedHead = saved.head;
  } else {
    const { scope, focus, empty, leads } = await prepareFocus({ ...options, exclude: config.exclude });
    if (empty) {
      console.log("No files in scope. No branch created or Codex calls made.");
      return;
    }
    if (options.path || options.since !== undefined) runOptions.focus = focus;
    runOptions.leads = leads;
    expectedHead = scope.head;
  }

  const budget = new TurnBudget(options.maxTurns ?? 60, { reserve, deadline, maxTokens });
  let ctx: GitContext = {};
  const outcome = createAuditResult();
  if (persist) {
    await budget.checkReserve();
    if (budget.stopReason) {
      closeAccount(budget);
      outcome.exitReason = budget.stopReason;
      console.log(formatDigest(outcome, budget, started, auditors, ctx));
      if (budget.usageError) process.exitCode = 1;
      return;
    }
    runOptions.onProgress = (round, name, commits) => {
      tui.setHeaderInfo(`Pass ${round} · ${name} · ${commits} commits · ${budget.turns}/${budget.maxTurns} turns`);
    };
  }
  tui.init();
  try {
    if (options.debug) {
      const log = path.join(await mkdtemp(path.join(os.tmpdir(), "driftlock-")), "audit.log");
      tui.enableDebugLogFile(log);
      tui.logLeft(`Debug log: ${log}`);
    }
    tui.setTitle(persist ? "Driftlock Persist" : "Driftlock Audit");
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
    await checkModels(budget, config, auditors, persist ? "persist" : options.report ? "apply" : "audit",
      msg => tui.logLeft(msg, "warn"), !runOptions.focus);
    const stop = budget.stopReason;
    if (stop) {
      outcome.exitReason = stop;
    } else {
      ctx = await ensureDriftlockBranch(cwd, options.worktree);
      if (expectedHead && ctx.originalHead !== expectedHead) throw new Error("HEAD changed during setup.");
      if (ctx.worktree) {
        runOptions.cwd = ctx.worktree;
        const root = ctx.worktree;
        config.exclude = config.exclude.map(file => path.resolve(root, path.relative(cwd, file)));
      }
      await budget.run(() => runAuditLoop(auditors, config, ctx, runOptions, outcome));
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    outcome.notes.set("Session", message);
    tui.logLeft(message, "error");
    process.exitCode = 1;
  } finally {
    closeAccount(budget);
    try {
      await restoreBranch(ctx, cwd);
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

  const { failures, committedPlans, exitReason } = outcome;
  if (persist) {
    const digest = formatDigest(outcome, budget, started, auditors, ctx);
    console.log(digest);
    if (ctx.branch) {
      try {
        console.log(`Digest saved to ${await saveDigest(cwd, ctx.branch, digest, outcome, budget, started)}`);
      } catch (error) {
        console.error(`Could not save digest. ${error}`);
      }
    }
  } else {
    console.log(`Driftlock · ${exitReason} · ${committedPlans.length} commits · ${budget.turns}/${budget.maxTurns} turns · ${budget.inputTokens} in / ${budget.outputTokens} out`);
    if (committedPlans.length) console.log(`Review changes with git show ${ctx.branch} or git diff ${ctx.originalHead}..${ctx.branch}`);
  }
  if (exitReason === "user_exit" && tui.getExitReason() !== "q") {
    process.exitCode = tui.getExitReason() === "SIGTERM" ? 143 : 130;
  }
  if (failures.length || exitReason === "failed" || exitReason === "usage_unavailable" ||
      (!persist && (exitReason === "turn_limit" || exitReason === "insufficient_turns"))) {
    if (failures.length) console.error(`Failed auditors: ${failures.join(", ")}`);
    process.exitCode = 1;
  }
  if (process.exitCode || exitReason === "user_exit" || !config.pullRequest.enabled || !committedPlans.length) return;
  if (!ctx.originalBranch) throw new Error("No base branch for the PR. Commits remain local.");

  // A persist run can end at the exact time or usage limit. Publish the
  // verified commit list without needing an extra Codex call.
  if (persist || budget.exhausted) {
    if (!(await pushBranch(ctx, cwd))) throw new Error("Push failed. Commits remain local.");
    await openPullRequest(ctx, cwd, {
      title: `Driftlock · ${committedPlans.length} improvements`,
      body: committedPlans.map(plan => `- ${plan.commitMessage}`).join("\n"),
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
