import { rank } from "../scan/scan";
import { analyze, compareAnalysis, type Analysis } from "../scan/analysis";
import { isScannable, isSourceFile, ScanLimitError, type Signal } from "../scan/signals";
import { checkSize, readCurrent, readBase, sortSources, type Scope, type Sources } from "../scan/repository";
import { inFocus, type Focus } from "./plan-utils";
import { inspectWorktreeFile } from "../git/worktree-file";
import { realpath } from "node:fs/promises";
import { affinity, classify, relevantPath } from "../maintenance/catalog";
import { disposition, fileHistory, knowledge, preferences, publicIssue } from "../maintenance/backlog";
import { profile, readObservations } from "../maintenance/observations";

const limit = 20;
const sampleSize = 100;
const empty = (): Sources => ({ files: [], skipped: [] });

// The edit boundary stays fixed for the whole run, including --since. Keep
// unchanged sources as context so even a newly added file can match them.
export class LeadQueue {
  private sources = empty();
  private baseline: Analysis = analyze(empty());
  private current: Analysis = analyze(empty());
  private signals: Signal[] = [];
  private files: Set<string>;
  private inspected = new Map<string, Set<string>>();
  private limited = false;
  private memory = knowledge([]);
  private auditors: string[] = [];

  constructor(
    readonly scope: Scope,
    private readonly boundary: Focus,
    private readonly exclude: string[]
  ) {
    this.files = new Set(scope.files.filter(file => inFocus(file, boundary)));
  }

  async recall(cwd: string) {
    const key = profile(cwd, this.scope, this.exclude);
    this.memory = knowledge(await readObservations(cwd, key, this.scope.head));
  }

  assign(auditors: string[]) {
    this.auditors = auditors;
  }

  // Hand routine leads to one suitable specialist when available. An
  // explicit single reviewer keeps full context, as do urgent findings.
  private assigned(item: Signal, auditor: string) {
    if (this.auditors.length < 2 || item.severity === "high") return true;
    const primary = classify(item).auditor;
    const owner = this.auditors.includes(primary) ? primary : this.auditors.find(name => affinity(name, item));
    return !owner || owner === auditor;
  }

  order(auditors: string[]) {
    const counts = new Map<string, number>();
    for (const item of this.signals) {
      if (disposition(item, this.current, this.memory).accepted) continue;
      const { auditor } = classify(item);
      counts.set(auditor, Math.max(counts.get(auditor) ?? 0, rank[item.severity]));
    }
    return [...auditors].sort((a, b) => (counts.get(b) ?? 0) - (counts.get(a) ?? 0));
  }

  async initialize(cwd: string) {
    try {
      await this.load(cwd, this.scope, false);
    } catch (error) {
      if (!(error instanceof ScanLimitError)) throw error;
      await this.sample(cwd);
    }
  }

  private async sample(cwd: string) {
    this.limited = true;
    const files = this.rankedFiles().filter(isScannable).slice(0, sampleSize);
    try {
      await this.load(cwd, { ...this.scope, files, changed: new Set(files) }, true);
    } catch (error) {
      if (!(error instanceof ScanLimitError)) throw error;
      // A single dense file can exceed the findings cap.
      this.baseline = analyze(empty());
      this.replace({ files: [], skipped: files });
    }
  }

  private async load(cwd: string, scope: Scope, changedOnly: boolean) {
    const current = await readCurrent(cwd, scope, changedOnly);
    this.baseline = analyze(await readBase(cwd, scope, this.exclude, changedOnly));
    this.replace(current);
  }

  private replace(sources: Sources) {
    checkSize(sources.files.reduce((sum, file) => sum + Buffer.byteLength(file.text), 0));
    this.current = analyze(sources);
    this.sources = sources;
    const delta = compareAnalysis(this.current, this.baseline);
    this.signals = delta.introduced.filter(item => this.files.has(item.path));
  }

  private rankedFiles(auditor = "") {
    const touches = this.scope.touches;
    return [...this.files].sort((a, b) => relevantPath(auditor, b) - relevantPath(auditor, a) ||
      (touches.get(b) ?? 0) - (touches.get(a) ?? 0) || a.localeCompare(b));
  }

  priorityRemaining(auditor: string) {
    const seen = this.inspected.get(auditor);
    return new Set(this.signals.filter(s => s.severity === "high" && !seen?.has(s.path)).map(s => s.path)).size;
  }

  private findingBatch(auditor: string, boundary: Focus, seen: Set<string>) {
    const touches = this.scope.touches;
    const info = new Map(this.signals.map(s => [s, disposition(s, this.current, this.memory)]));
    const eligible = this.signals.filter(s => !info.get(s)?.accepted && inFocus(s.path, boundary) && this.assigned(s, auditor));
    const candidates = [...eligible].sort((a, b) =>
      Number(b.id === boundary.request?.issue) - Number(a.id === boundary.request?.issue) ||
      Number(seen.has(a.path)) - Number(seen.has(b.path)) ||
      Number(b.severity === "high") - Number(a.severity === "high") ||
      affinity(auditor, b) - affinity(auditor, a) || rank[b.severity] - rank[a.severity] ||
      info.get(b)!.recurrences - info.get(a)!.recurrences ||
      relevantPath(auditor, b.path) - relevantPath(auditor, a.path) ||
      (touches.get(b.path) ?? 0) - (touches.get(a.path) ?? 0));
    // One noisy file should never crowd out all other urgent files.
    const priority = new Map<string, Signal>();
    for (const item of candidates) {
      if (item.severity === "high" && !seen.has(item.path) && !priority.has(item.path)) priority.set(item.path, item);
      if (priority.size === limit) break;
    }
    const selected = boundary.request?.issue ? candidates.slice(0, 1) : [];
    const batch = [...new Set([...selected, ...priority.values(), ...candidates.slice(0, limit)])].slice(0, limit);
    const findings = batch.map(item => {
      const { recurrences, rejectedRuns } = info.get(item)!;
      return { ...publicIssue(item), recurrences, rejectedRuns };
    });
    const acceptedExceptions = this.signals.filter(s => info.get(s)?.accepted).slice(0, 10)
      .map(s => ({ rule: s.rule, path: s.path, line: s.line, reason: info.get(s)?.accepted }));
    return { findings, acceptedExceptions, eligible, priorityLeads: [...priority.keys()] };
  }

  private suggestions(auditor: string, boundary: Focus, seen: Set<string>, findings: { path: string }[]) {
    const touches = this.scope.touches;
    const ranked = this.rankedFiles(auditor).filter(f => inFocus(f, boundary));
    const skipped = new Set(this.sources.skipped.filter(path => this.files.has(path)));
    const hotspots = ranked.filter(file => !seen.has(file) && touches.has(file) && !skipped.has(file))
      .slice(0, 10).map(path => ({ path, commits: touches.get(path) }));
    const suggested = new Set([...findings, ...hotspots].map(item => item.path));
    const folders = new Set<string>();
    const uncovered: string[] = [];
    for (const file of ranked) {
      if (seen.has(file) || suggested.has(file) || skipped.has(file) || this.scope.sparse.has(file)) continue;
      if (!isSourceFile(file) && !(auditor === "documentation" && /\.(mdx?|rst)$/i.test(file))) continue;
      const folder = file.slice(0, file.lastIndexOf("/") + 1);
      if (folders.has(folder)) continue;
      folders.add(folder);
      uncovered.push(file);
      if (uncovered.length === 6) break;
    }
    return { hotspots, uncovered, skippedByScanner: [...skipped].slice(0, 10) };
  }

  focus(auditor: string, boundary = this.boundary): Focus {
    const seen = this.inspected.get(auditor) ?? new Set<string>();
    const { findings, acceptedExceptions, eligible, priorityLeads } = this.findingBatch(auditor, boundary, seen);
    return {
      ...boundary, priorityLeads, targets: eligible,
      hints: {
        auditor, base: this.scope.base, findings, acceptedExceptions,
        ...this.suggestions(auditor, boundary, seen, findings),
        frequentlyChangedTogether: this.scope.cochanges?.filter(pair =>
          this.files.has(pair.path) || this.files.has(pair.related)).slice(0, 8),
        preferredImplementations: preferences(this.memory, this.current).slice(0, 10),
        restoredAfterCleanup: this.limited ? [] : fileHistory(this.memory, this.current).reverted
          .filter(item => inFocus(item.path, boundary)).slice(0, 10),
        uninspected: this.files.size - seen.size, limited: this.limited,
      },
    };
  }

  observe(auditor: string, paths: string[]) {
    const seen = this.inspected.get(auditor) ?? new Set<string>();
    for (const path of paths) {
      const file = path.replace(/^\.\//, "");
      if (this.files.has(file)) seen.add(file);
    }
    this.inspected.set(auditor, seen);
  }

  async refresh(cwd: string, edits: string[]) {
    const changed = new Set(edits.map(f => f.replace(/^\.\//, "")).filter(f => inFocus(f, this.boundary)));
    const root = await realpath(cwd);
    for (const file of changed) {
      for (const seen of this.inspected.values()) seen.delete(file);
      if ((await inspectWorktreeFile(root, file)).stat) this.files.add(file);
      else this.files.delete(file);
    }
    if (this.limited) return this.sample(cwd);
    const scope = { ...this.scope, files: [...changed], changed };
    try {
      const fresh = await readCurrent(cwd, scope, true);
      // Re-read only the changed files, but rebuild the window index in the
      // same order as a fresh scan. A suppressed, overlapping window may now
      // be the first occurrence, even in a file with no displayed match.
      const files = this.sources.files.filter(item => !changed.has(item.path)).concat(fresh.files);
      sortSources(files, this.scope.changed);
      this.replace({ files, skipped: this.sources.skipped.filter(f => !changed.has(f)).concat(fresh.skipped) });
    } catch (error) {
      if (!(error instanceof ScanLimitError)) throw error;
      await this.sample(cwd);
    }
  }

  summary(auditor: string) {
    const seen = this.inspected.get(auditor) ?? new Set();
    const remaining = this.signals.filter(item => !seen.has(item.path) && this.assigned(item, auditor) &&
      !disposition(item, this.current, this.memory).accepted).length;
    const gaps = this.limited ? " · scan limited by repository size or findings count" : "";
    const skipped = this.sources.skipped.filter(f => this.files.has(f)).length;
    return `${seen.size}/${this.files.size} files reported inspected · ${remaining} leads outside reported coverage · ${skipped} skipped by scanner${gaps}`;
  }
}
