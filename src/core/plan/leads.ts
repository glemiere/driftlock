import { compareSignals, rank } from "../scan/scan";
import { detectSignals, isSourceFile, MAX_SIGNALS, ScanLimitError, type DuplicateIndex, type Signal } from "../scan/signals";
import { readCurrent, readBase, type Scope } from "../scan/repository";
import { inFocus, type Focus } from "./plan-utils";
import { inspectWorktreeFile } from "../git/worktree-file";
import { realpath } from "node:fs/promises";

const limit = 20;

// Static leads are hints. The original edit boundary is immutable, including
// the exact --since file set, even after the branch advances.
export class LeadQueue {
  private index: DuplicateIndex = new Map();
  private baseline: Signal[] = [];
  private current: Signal[] = [];
  private signals: Signal[] = [];
  private files: Set<string>;
  private ranked?: string[];
  private inspected = new Map<string, Set<string>>();
  private skipped = new Set<string>();
  private limited = false;

  constructor(
    private readonly scope: Scope,
    private readonly boundary: Focus,
    private readonly exclude: string[]
  ) {
    this.files = new Set(scope.files.filter(file => inFocus(file, boundary)));
  }

  async initialize(cwd: string) {
    // Include unchanged originals when detecting copies in new files.
    try {
      await this.load(cwd, this.scope, false);
    } catch (error) {
      if (!(error instanceof ScanLimitError)) throw error;
      // Keep large repositories usable. Bound the fallback by both the file
      // count and the scanner's per-file size limit.
      this.limited = true;
      this.index.clear();
      const files = this.rankedFiles().filter(isSourceFile).slice(0, 100);
      const scope = { ...this.scope, files, changed: new Set(files) };
      try {
        await this.load(cwd, scope, true);
      } catch (sampleError) {
        if (!(sampleError instanceof ScanLimitError)) throw sampleError;
        // One very dense file can exceed the findings cap on its own.
        // Keep file activity and coverage usable, never claim a full scan.
        this.current = [];
        this.baseline = [];
        this.signals = [];
        this.index.clear();
        this.skipped = new Set(files);
      }
    }
  }

  private async load(cwd: string, scope: Scope, changedOnly: boolean) {
    const current = await readCurrent(cwd, scope, changedOnly);
    this.current = detectSignals(current.files, this.index);
    this.skipped = new Set(current.skipped.filter(file => this.files.has(file)));
    // The comparison commit is immutable. Keep its fingerprints instead of
    // listing its tree and re-reading blobs on every subsequent pass.
    this.baseline = detectSignals((await readBase(cwd, scope, this.exclude, changedOnly)).files);
    this.updateFindings();
  }

  private updateFindings() {
    const { introduced } = compareSignals(this.current, this.baseline);
    this.signals = introduced.filter(item => this.files.has(item.path));
  }

  private rankedFiles() {
    const touches = this.scope.touches;
    return this.ranked ??= [...this.files].sort((a, b) => (touches.get(b) ?? 0) - (touches.get(a) ?? 0) || a.localeCompare(b));
  }

  focus(auditor: string): Focus {
    const seen = this.inspected.get(auditor) ?? new Set();
    const touches = this.scope.touches;
    const candidates = [...this.signals].sort((a, b) =>
      Number(seen.has(a.path)) - Number(seen.has(b.path)) ||
      rank[b.severity] - rank[a.severity] ||
      (touches.get(b.path) ?? 0) - (touches.get(a.path) ?? 0));
    const findings = candidates.slice(0, limit).map(({ fingerprint, ...finding }) => finding);
    const hotspots = this.rankedFiles().filter(file => !seen.has(file) && touches.has(file))
      .slice(0, 10).map(path => ({ path, commits: touches.get(path) }));
    // Include quieter modules, even when there are no signals or recent
    // commits. Suggest at most one file per folder and avoid repeating leads.
    const suggested = new Set([...findings, ...hotspots].map(item => item.path));
    const folders = new Set<string>();
    const uncovered: string[] = [];
    for (const file of this.rankedFiles()) {
      if (seen.has(file) || suggested.has(file) || this.skipped.has(file) || this.scope.sparse.has(file)) continue;
      if (!isSourceFile(file) && !(auditor === "documentation" && /\.(mdx?|rst)$/i.test(file))) continue;
      const folder = file.slice(0, file.lastIndexOf("/") + 1);
      if (folders.has(folder)) continue;
      folders.add(folder);
      uncovered.push(file);
      if (uncovered.length === 6) break;
    }
    return {
      ...this.boundary,
      priorityLeads: [...new Set(findings.filter(item => item.severity === "high" && !seen.has(item.path)).map(item => item.path))],
      hints: {
        base: this.scope.base, findings, hotspots, uncovered,
        uninspected: this.files.size - seen.size,
        skippedByScanner: [...this.skipped].slice(0, 10), limited: this.limited,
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
    const changed = new Set(edits.map(file => file.replace(/^\.\//, "")));
    for (const item of this.current) {
      if (item.related && changed.has(item.related.path)) changed.add(item.path);
    }
    this.current = this.current.filter(item => !changed.has(item.path));
    for (const [key, location] of this.index) if (changed.has(location.path)) this.index.delete(key);
    for (const file of changed) {
      this.skipped.delete(file);
      for (const seen of this.inspected.values()) seen.delete(file);
    }
    // Preserve the duplicate index for unchanged files. Re-read only edited
    // paths and matches whose original was edited.
    const files = [...changed].filter(file => inFocus(file, this.boundary));
    const scope = { ...this.scope, files, changed };
    try {
      const fresh = await readCurrent(cwd, scope, true);
      const refreshed = detectSignals(fresh.files, this.index);
      if (this.current.length + refreshed.length > MAX_SIGNALS) throw new ScanLimitError();
      this.current.push(...refreshed);
      for (const file of fresh.skipped) this.skipped.add(file);
    } catch (error) {
      if (!(error instanceof ScanLimitError)) throw error;
      this.limited = true;
      for (const [key, location] of this.index) if (changed.has(location.path)) this.index.delete(key);
      for (const file of files) this.skipped.add(file);
    }
    const root = await realpath(cwd);
    for (const file of files) {
      if ((await inspectWorktreeFile(root, file)).stat) this.files.add(file);
      else this.files.delete(file);
    }
    this.ranked = undefined;
    this.updateFindings();
  }

  summary(auditor: string) {
    const seen = this.inspected.get(auditor) ?? new Set();
    const remaining = this.signals.filter(item => !seen.has(item.path)).length;
    const gaps = this.limited ? " · scan limited by repository size or findings count" : "";
    return `${seen.size}/${this.files.size} files reported inspected · ${remaining} leads outside reported coverage · ${this.skipped.size} skipped by scanner${gaps}`;
  }
}
