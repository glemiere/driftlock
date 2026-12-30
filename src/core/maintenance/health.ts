import type { Scope } from "../scan/repository";
import { compareAnalysis, type Analysis } from "../scan/analysis";
import type { Signal } from "../scan/signals";
import { backlog, impact, knowledge, preferences } from "./backlog";
import { classify } from "./catalog";
import type { Observation } from "./observations";

function counts(list: Signal[], key: (item: Signal) => string) {
  const result = new Map<string, number>();
  for (const item of list) {
    const name = key(item);
    result.set(name, (result.get(name) ?? 0) + 1);
  }
  return result;
}

function dimensions(current: Analysis, prior: Analysis | undefined, key: (item: Signal) => string) {
  const before = counts(prior?.signals ?? [], key);
  const after = counts(current.signals, key);
  const names = [...new Set([...before.keys(), ...after.keys()])].sort();
  return names.map(name => ({
    name, before: prior ? before.get(name) ?? 0 : null, current: after.get(name) ?? 0,
  }));
}

function metrics(data: Analysis) {
  const overlap = data.signals.filter(s => s.rule === "duplicate-block").reduce((sum, s) => sum + (s.size ?? 0), 0);
  return {
    files: data.digests.size, skipped: data.skipped, findings: data.signals.length, productionLines: data.productionLines,
    duplicatedLines: overlap,
  };
}

export function health(scope: Scope, current: Analysis, prior: Analysis | undefined, records: Observation[]) {
  const memory = knowledge(records);
  const items = backlog(current, scope, memory);
  const live = items.filter(item => item.status === "open" || item.status === "recurring");
  const delta = prior && compareAnalysis(current, prior);
  const totals = counts(current.signals, item => item.path);
  const hotspots = [...current.digests.keys()].map(path => ({
    path, commits: scope.touches.get(path) ?? 0, findings: totals.get(path) ?? 0,
  })).filter(row => row.findings && row.commits)
    .sort((a, b) => b.commits - a.commits || b.findings - a.findings || a.path.localeCompare(b.path)).slice(0, 10);
  return {
    version: 1, head: scope.head, base: scope.base, paths: scope.paths, before: prior ? metrics(prior) : null,
    current: metrics(current), observations: new Set(records.map(item => item.commit)).size,
    dimensions: dimensions(current, prior, item => classify(item).vertical), rules: dimensions(current, prior, item => item.rule),
    change: delta && {
      introduced: delta.introduced.length - delta.increased.length, grew: delta.increased.length,
      resolved: delta.resolved.length, reduced: delta.reduced.length, unobserved: delta.unobserved,
    },
    open: live.length, accepted: items.filter(item => item.status === "accepted").length,
    recurring: live.filter(item => item.status === "recurring").map(item => ({ id: item.id, path: item.path, rule: item.rule, times: item.recurrences })),
    preferred: preferences(memory, current), impact: impact(records, current, memory), hotspots, cochanges: scope.cochanges ?? [],
    recommended: live.slice(0, 5),
  };
}
