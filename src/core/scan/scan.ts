import { analyze, compareAnalysis, describeChange } from "./analysis";
import { readBase, readCurrent, resolveScope, type ScopeOptions, type Scope } from "./repository";
import type { Signal } from "./signals";

export { compareSignals } from "./compare";

export const rank = { high: 3, medium: 2, low: 1 };
export type Severity = keyof typeof rank;
export type ScanReport = {
  version: number;
  head: string | null;
  base: string | null;
  paths: string[];
  filesScanned: number;
  skipped: string[];
  skippedInBase: string[];
  existing: number;
  grew?: number;
  findings: Signal[];
  resolved: Signal[];
  reduced?: Signal[];
  unobserved?: number;
  hotspots: { path: string; commits: number; findings: number }[];
};

export async function scan(cwd: string, options: ScopeOptions) {
  const scope = await resolveScope(cwd, options);
  return scanScope(cwd, scope, options.exclude);
}

export async function scanScope(cwd: string, scope: Scope, exclude: string[], changedOnly = false) {
  const current = analyze(await readCurrent(cwd, scope, changedOnly));
  const prior = analyze(await readBase(cwd, scope, exclude, changedOnly));
  const { introduced, resolved, reduced, increased, unobserved } = compareAnalysis(current, prior);
  const grew = new Map(increased.map(pair => [pair.after, pair.before]));
  const totals = new Map<string, number>();
  for (const item of current.signals) totals.set(item.path, (totals.get(item.path) ?? 0) + 1);
  const hotspots = [...current.digests.keys()]
    .map(path => ({
      path,
      commits: scope.touches.get(path) ?? 0,
      findings: totals.get(path) ?? 0,
    }))
    .filter(item => item.commits >= 2 && (!scope.base || scope.changed.has(item.path)))
    .sort((a, b) => b.commits - a.commits || b.findings - a.findings)
    .slice(0, 10);
  const findings = introduced.sort((a, b) => rank[b.severity] - rank[a.severity] ||
    (scope.touches.get(b.path) ?? 0) - (scope.touches.get(a.path) ?? 0));
  const report: ScanReport = {
    version: 1, head: scope.head, base: scope.base, paths: scope.paths,
    filesScanned: current.digests.size, skipped: current.skipped, skippedInBase: prior.skipped,
    existing: current.signals.length - introduced.length, grew: increased.length,
    unobserved,
    findings: findings.map(item => describeChange(item, grew.get(item))),
    resolved, reduced: reduced.map(({ after, before }) => describeChange(after, before)), hotspots,
  };
  return { scope, report, current, prior };
}
