import type { Focus } from "../plan/plan-utils";
import { analyze, compareAnalysis, type Analysis } from "../scan/analysis";
import { readBase, type Scope } from "../scan/repository";
import { ScanLimitError, type Signal } from "../scan/signals";
import type { Objective } from "./objectives";
import type { Workflow } from "./workflows";

export type OutcomeCounts = {
  introduced: number;
  increased: number;
  resolved: number;
  reduced: number;
  remaining: number;
  limited: boolean;
  productionLineDelta: number;
};

export type Outcome = OutcomeCounts & {
  objectives: { id: string; rule: string; kind: Objective["kind"]; from?: number; to?: number; retainedId?: string }[];
};

export function summarizeOutcome(counts: OutcomeCounts) {
  const coverage = counts.limited ? " · partial coverage" : "";
  const lines = (counts.productionLineDelta > 0 ? "+" : "") + counts.productionLineDelta;
  return `${counts.resolved} resolved · ${counts.reduced} reduced · ${counts.introduced} new · ${counts.increased} grew · ${counts.remaining} remaining · change of ${lines} nonblank production lines${coverage}`;
}

export function summarizeObjectives(outcome: Outcome) {
  return outcome.objectives.map(goal => {
    const change = goal.from === undefined ? "" : `  ·  ${goal.from} → ${goal.to || "cleared"}`;
    return `Verified ${goal.kind}:${goal.id}  ·  ${goal.rule}${change}`;
  });
}

type Delta = ReturnType<typeof compareAnalysis>;

function counts(delta: Delta, before: Analysis, current: Analysis, limited: boolean): OutcomeCounts {
  return {
    introduced: delta.introduced.length - delta.increased.length,
    increased: delta.increased.length, resolved: delta.resolved.length,
    reduced: delta.reduced.length, remaining: current.signals.length,
    productionLineDelta: current.productionLines - before.productionLines,
    limited: limited || !!before.skipped.length || !!current.skipped.length,
  };
}

function label(item: Signal) {
  return `${item.rule} in ${item.path}:${item.line}`;
}

function checkRegressions(before: Analysis, after: Analysis, delta: Delta, workflow?: Workflow) {
  const forbidden = delta.introduced.find(item => item.rule === "merge-conflict" || item.rule === "suppression");
  if (forbidden) throw new Error(`Candidate introduces ${label(forbidden)}. Refusing to commit new drift.`);
  if (workflow === "clean" || workflow === "harden" || workflow === "refactor") {
    const previouslySkipped = new Set(before.skipped);
    const skipped = after.skipped.find(path => !previouslySkipped.has(path));
    if (skipped) throw new Error("Candidate puts a file outside scanner coverage: " + skipped);
  }
  if (workflow === "clean" && delta.introduced.some(item => item.severity !== "low")) {
    throw new Error("Cleanup introduces new medium or high severity findings.");
  }
}

export function verifyOutcomes(before: Analysis, after: Analysis, goals: Objective[], limited = false, workflow?: Workflow): Outcome {
  const delta = compareAnalysis(after, before);
  checkRegressions(before, after, delta, workflow);
  const metrics = counts(delta, before, after, limited);
  if (workflow === "clean" && !goals.length && (metrics.limited || metrics.productionLineDelta >= 0)) {
    throw new Error("Cleanup without a finding must measurably reduce production source with complete coverage.");
  }
  const objectives = goals.map(({ kind, target }) => {
    const original = before.signals.find(item => item.id === target.id);
    if (!original || original.size !== target.size || limited) {
      throw new Error(`Cannot verify ${kind}:${target.id} against the exact parent tree.`);
    }
    const reduced = delta.reduced.find(pair => pair.before === original);
    if (!delta.resolved.includes(original) && !(kind === "reduce" && reduced)) {
      throw new Error(`Unmet objective ${kind}:${target.id} (${label(target)}).`);
    }
    // A new name, an extracted copy or growth elsewhere can all make the
    // original ID disappear without removing the problem.
    const replacement = delta.introduced.find(item => item.rule === original.rule);
    if (replacement) throw new Error(`Cannot credit ${kind}:${target.id} while introducing or growing ${label(replacement)}.`);
    return { id: target.id!, rule: target.rule, kind, from: target.size, to: reduced?.after.size ?? 0, retainedId: reduced?.after.id };
  });
  return { ...metrics, objectives };
}

// Measure immutable Git objects from the private index, never a working copy
// that a hook or a concurrent process might have changed after review.
export class OutcomeTracker {
  initial?: Analysis;
  tip?: Analysis;
  net?: OutcomeCounts;
  private lastCommit?: string;
  private limited = false;
  private achieved = new Map<string, Outcome["objectives"][number]>();

  constructor(private readonly cwd: string, private readonly exclude: string[]) { }

  protect(goals: Outcome["objectives"]) {
    for (const goal of goals) {
      this.achieved.set(goal.id, goal);
      if (goal.retainedId) this.achieved.set(goal.retainedId, goal);
    }
  }

  private preserve(after: Analysis, partial: boolean) {
    if (!this.achieved.size) return;
    if (partial) throw new Error("Cannot recheck earlier objectives with partial coverage.");
    const active = new Map(after.signals.map(s => [s.id, s]));
    for (const [id, goal] of this.achieved) {
      const item = active.get(id);
      if (item && (!goal.to || item.size === undefined || item.size > goal.to)) {
        throw new Error("Candidate regresses a verified objective: " + id);
      }
    }
  }

  async measure(base: string, tree: string, edits: string[], focus: Focus | undefined, goals: Objective[]) {
    const scope: Scope = {
      base, head: base, files: [], paths: focus?.paths ?? [], sparse: new Set(), touches: new Map(),
      changed: new Set(focus?.changedFiles ?? []),
    };
    const load = async (ref: string, partial: boolean) => {
      const target = { ...scope, base: ref, changed: partial ? new Set(edits) : scope.changed };
      return analyze(await readBase(this.cwd, target, this.exclude, partial));
    };
    let before: Analysis;
    let after: Analysis;
    let partial = false;
    try {
      before = this.lastCommit === base && this.tip ? this.tip : await load(base, false);
      after = await load(tree, false);
    } catch (error) {
      if (!(error instanceof ScanLimitError)) throw error;
      // Still check unambiguous, local regressions on large repositories.
      partial = true;
      before = await load(base, true);
      after = await load(tree, true);
    }
    this.preserve(after, partial);
    const outcome = verifyOutcomes(before, after, goals, partial, focus?.request?.workflow);
    return {
      outcome,
      committed: (commit?: string) => {
        this.protect(outcome.objectives);
        if (!this.initial) this.initial = before;
        this.limited ||= partial;
        this.tip = after;
        this.lastCommit = partial ? undefined : commit;
        // A partial scan may cover a different set of files each time.
        if (!this.limited) this.net = counts(compareAnalysis(after, this.initial), this.initial, after, false);
        else this.net = undefined;
      },
    };
  }
}
