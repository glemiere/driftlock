import { InvalidArgumentError } from "commander";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { git } from "../../core/git/git-cli";
import type { GitContext } from "../../core/git/git-manager";
import type { AuditLoopResult } from "../../core/orchestrator";
import type { TurnBudget } from "../../core/utils/codex-turn";
import { plain } from "./scan";
import { redactDiagnostics } from "../../core/utils/prompt";

export function parseDuration(text: string): number {
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(text);
  const ms = match && (Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0)) * 1000;
  if (!ms || !Number.isSafeInteger(ms) || ms > 8640000000000000 - Date.now()) {
    throw new InvalidArgumentError("Use a positive duration such as 30m, 4h or 1h30m.");
  }
  return ms;
}

export function nextLocalTime(text: string, now = new Date()): number {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(text)) {
    throw new InvalidArgumentError("Use local time in 24-hour HH:MM format.");
  }
  const [hour, minute] = text.split(":").map(Number);
  const target = new Date(now);
  if (hour * 60 + minute <= now.getHours() * 60 + now.getMinutes()) {
    target.setDate(target.getDate() + 1);
  }
  target.setHours(hour, minute, 0, 0);
  if (target.getHours() !== hour || target.getMinutes() !== minute) {
    throw new InvalidArgumentError("That local time falls in a clock change. Choose another time.");
  }
  return target.getTime();
}

export function parseReserve(text: string) {
  if (!/^([1-9]\d?|100)%$/.test(text)) {
    throw new InvalidArgumentError("Use a percentage between 1% and 100%, such as 20%.");
  }
  return Number(text.slice(0, -1));
}

const descriptions: Record<AuditLoopResult["exitReason"], string> = {
  user_exit: "Stop requested",
  failed: "Session ended with errors",
  no_more_plans: "No further changes in a full pass",
  round_limit: "Round limit reached",
  commit_limit: "Commit limit reached",
  turn_limit: "Turn limit reached",
  insufficient_turns: "Too few calls remaining to verify the next plan",
  token_limit: "Token limit reached",
  time_limit: "Time limit reached",
  reserve_limit: "Codex reserve reached",
  usage_unavailable: "Usage unavailable",
};

export function formatDigest(
  result: AuditLoopResult, budget: TurnBudget, started: number, auditors: string[], ctx: GitContext
): string {
  const { committedPlans, rounds, exitReason, notes } = result;
  const minutes = Math.floor((Date.now() - started) / 60000);
  const lines = [
    `Driftlock persist  ·  ${descriptions[exitReason]}`,
    `${auditors.map(plain).join(", ")}  ·  ${rounds} ${rounds === 1 ? "pass" : "passes"} started  ·  ${minutes ? minutes + " min" : "under 1 min"}`,
    `${committedPlans.length} commit${committedPlans.length === 1 ? "" : "s"}  ·  ${result.rejections} rejected plan${result.rejections === 1 ? "" : "s"}  ·  ${budget.turns}/${budget.maxTurns} turns`,
    `${budget.inputTokens} input tokens (${budget.cachedInputTokens} cached)  ·  ${budget.outputTokens} output tokens`,
  ];
  if (budget.lastRemaining !== undefined) {
    lines.push(`Codex remaining at first and last checks  ·  ${budget.firstRemaining}% → ${budget.lastRemaining}%  ·  ${budget.limits?.reserve}% reserve`);
  }
  if (budget.usageError) lines.push(plain(budget.usageError));
  if (ctx.branch) lines.push(`Branch  ${ctx.branch}`);
  if (budget.calls.length) {
    const streamed = budget.calls.reduce((count, call) => count + call.streamedTurns, 0);
    if (streamed !== budget.turns) lines.push(`${budget.turns} SDK calls · ${streamed} streamed turns started`);
    const roles = new Map<string, { calls: number; errors: number; ms: number; tokens: number }>();
    for (const call of budget.calls) {
      const key = [plain(call.role), call.model, call.effort].filter(Boolean).join(" · ");
      const stats = roles.get(key) ?? { calls: 0, errors: 0, ms: 0, tokens: 0 };
      stats.calls++;
      if (call.status !== "ok") stats.errors++;
      stats.ms += call.elapsedMs;
      stats.tokens += call.input + call.output;
      roles.set(key, stats);
    }
    lines.push("", "Codex calls by role and requested settings");
    for (const [role, stats] of roles) {
      lines.push(`  ${plain(role)}  ·  ${stats.calls} calls, ${stats.errors} errors, ${stats.tokens} tokens, ${(stats.ms / 1000).toFixed(1)}s`);
    }
  }
  if (result.coverage.size) {
    lines.push("", "Current coverage");
    for (const [name, summary] of result.coverage) lines.push(`  ${plain(name)}  ·  ${summary}`);
  }
  if (committedPlans.length) {
    lines.push("", "Completed");
    for (const plan of committedPlans) {
      lines.push(`  ${plan.commit?.slice(0, 10) ?? ""}  ${plain(plan.auditorName)}  ·  ${plain(plan.commitMessage)}`);
      if (plan.tree) lines.push(`    Tree ${plan.tree.slice(0, 10)}  ·  ${plan.checks?.join(", ") || "command checks disabled"}`);
    }
  }
  if (notes.size) {
    lines.push("", "What stopped or remains unresolved");
    for (const [auditor, reason] of notes) lines.push(`  ${plain(auditor)}  ·  ${plain(reason).slice(0, 400)}`);
  }
  if (ctx.branch && committedPlans.length) lines.push("", `git diff ${ctx.originalHead}..${ctx.branch}`);
  return redactDiagnostics(lines.join("\n"));
}

// Store a private, plain-text copy alongside the worktree's Git metadata.
// A digest must never become input to the next scan, commit or quality gate.
export async function saveDigest(
  cwd: string, branch: string, text: string, result: AuditLoopResult, budget: TurnBudget, started: number
) {
  const root = (await git(cwd, ["rev-parse", "--absolute-git-dir"])).trimEnd();
  const dir = path.join(root, "driftlock", "runs");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, path.basename(branch) + ".txt");
  await writeFile(file, text + "\n", { flag: "wx", mode: 0o600 });
  const metrics = {
    version: 1, branch, stop: result.exitReason, calls: budget.calls,
    startedAt: new Date(started).toISOString(), elapsedMs: Date.now() - started,
    limits: { maxTurns: budget.maxTurns, ...budget.limits },
    failedAuditors: result.failures, passes: result.rounds, rejections: result.rejections,
    coverage: Object.fromEntries(result.coverage),
    inputTokens: budget.inputTokens, cachedInputTokens: budget.cachedInputTokens, outputTokens: budget.outputTokens,
    firstRemaining: budget.firstRemaining, lastRemaining: budget.lastRemaining,
    commits: result.committedPlans.map(({ commit, tree, auditorName, pass, checks }) => ({
      commit, tree, auditorName, pass, checks,
    })),
  };
  await writeFile(file.replace(/\.txt$/, ".json"), JSON.stringify(metrics, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  return file;
}
