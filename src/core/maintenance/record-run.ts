import { analyze, compareAnalysis } from "../scan/analysis";
import { readBase, type Scope } from "../scan/repository";
import type { AuditLoopResult } from "../orchestrator";
import type { TurnBudget } from "../utils/codex-turn";
import { profile, remember, snapshot } from "./observations";

export async function pinned(cwd: string, scope: Scope, exclude: string[], ref: string) {
  const sources = await readBase(cwd, { ...scope, base: ref, changed: new Set() }, exclude, false);
  return analyze(sources);
}

export async function recordRun(
  cwd: string, scope: Scope, exclude: string[], result: AuditLoopResult, usage: TurnBudget
) {
  const base = scope.head;
  if (!base) return;
  const key = profile(cwd, scope, exclude);
  const commits = result.committedPlans;
  const tip = commits.length ? commits[commits.length - 1].commit : base;
  if (!tip) return;

  // Rebuild canonical path order from immutable commits. A --since review
  // orders changed copies last, which must not move IDs in the durable queue.
  const initial = await pinned(cwd, scope, exclude, base);
  const current = tip === base ? initial : await pinned(cwd, scope, exclude, tip);
  const delta = compareAnalysis(current, initial);
  const start = snapshot(key, base, initial);
  if (base !== tip) await remember(cwd, start);
  const observed = snapshot(key, tip, current);
  // Preserve only known IDs with unchanged evidence, never a reviewer's
  // rejection text, raw proposal, command output or untrusted identifiers.
  const evidence = new Map(start.issues.map(item => [item.id, item.evidence]));
  const rejected = new Set(result.rejectedIssues);
  const paths = new Set([...initial.digests.keys(), ...current.digests.keys()]);
  const skipped = new Set([...initial.skipped, ...current.skipped]);
  const files = [...paths].filter(path => !skipped.has(path) && initial.digests.get(path) !== current.digests.get(path))
    .map(path => ({ path, from: initial.digests.get(path) ?? null, to: current.digests.get(path) ?? null }));
  observed.run = {
    base, files, commits: commits.length, tokens: usage.inputTokens + usage.outputTokens, calls: usage.turns,
    rejections: result.rejections, removed: delta.resolved.map(item => item.id!),
    rejected: observed.issues.filter(item => rejected.has(item.id) && item.evidence === evidence.get(item.id)).map(item => item.id),
    reduced: delta.reduced.map(pair => ({ id: pair.after.id!, size: pair.after.size! })),
  };
  await remember(cwd, observed);
}
