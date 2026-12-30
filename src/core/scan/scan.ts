import { detectSignals, type Signal } from "./signals";
import { readBase, readCurrent, resolveScope, type ScopeOptions, type Scope } from "./repository";

export const rank = { high: 3, medium: 2, low: 1 };
export type Severity = keyof typeof rank;
export type ScanReport = Awaited<ReturnType<typeof scan>>["report"];

export function compareSignals(current: Signal[], baseline: Signal[]) {
  const remaining = new Map<string, Signal[]>();
  for (const finding of baseline) {
    const matches = remaining.get(finding.fingerprint) ?? [];
    matches.push(finding);
    remaining.set(finding.fingerprint, matches);
  }
  // Multiplicity matters: a second suppression or third copy is still new.
  const introduced = current.filter(item => !remaining.get(item.fingerprint)?.pop());
  const resolved = [...remaining.values()].flat();
  return { introduced, resolved };
}

export async function scan(cwd: string, options: ScopeOptions) {
  const scope = await resolveScope(cwd, options);
  return scanScope(cwd, scope, options.exclude);
}

export async function scanScope(cwd: string, scope: Scope, exclude: string[], changedOnly = false) {
  const current = await readCurrent(cwd, scope, changedOnly);
  const findings = detectSignals(current.files);
  const prior = await readBase(cwd, scope, exclude, changedOnly);
  const skipped = new Set(current.skipped);
  const comparable = detectSignals(prior.files).filter(item =>
    !skipped.has(item.path) && !(item.related && skipped.has(item.related.path))
  );
  const { introduced, resolved } = compareSignals(findings, comparable);
  const totals = new Map<string, number>();
  for (const item of findings) totals.set(item.path, (totals.get(item.path) ?? 0) + 1);
  const hotspots = current.files
    .map(({ path }) => ({
      path,
      commits: scope.touches.get(path) ?? 0,
      findings: totals.get(path) ?? 0,
    }))
    .filter(item => item.commits >= 2 && (!scope.base || scope.changed.has(item.path)))
    .sort((a, b) => b.commits - a.commits || b.findings - a.findings)
    .slice(0, 10);
  introduced.sort((a, b) => rank[b.severity] - rank[a.severity] ||
    (scope.touches.get(b.path) ?? 0) - (scope.touches.get(a.path) ?? 0));
  return {
    scope,
    report: {
      version: 1,
      head: scope.head,
      base: scope.base,
      paths: scope.paths,
      filesScanned: current.files.length,
      skipped: current.skipped,
      skippedInBase: prior.skipped,
      existing: findings.length - introduced.length,
      findings: introduced,
      resolved,
      hotspots,
    },
  };
}
