import { rank } from "../scan/scan";
import type { Analysis } from "../scan/analysis";
import type { Scope } from "../scan/repository";
import type { Signal } from "../scan/signals";
import { classify } from "./catalog";
import { recordIssue, type Observation, type Recorded } from "./observations";

type History = {
  last: Recorded;
  firstSeen: string;
  lastSeen: string;
  lastCommit: string;
  observations: number;
  recurrences: number;
  rejectedRuns: number;
  closed: boolean;
  accepted?: string;
};

type Knowledge = {
  previous: Map<string, History>;
  preferences: Map<string, { digest: string; reason: string }>;
  files: Map<string, { commit: string; from: string | null; to: string | null }>;
};

function updateHistory(item: Recorded, past: History | undefined, { at, commit }: Observation, rejected: boolean): History {
  const unchanged = past?.last.evidence === item.evidence && !past.closed ? past : undefined;
  return {
    last: item, firstSeen: past?.firstSeen ?? at, lastSeen: at, lastCommit: commit,
    observations: (past?.observations ?? 0) + Number(past?.lastCommit !== commit),
    recurrences: (past?.recurrences ?? 0) + Number(!!past?.closed), closed: false,
    accepted: unchanged?.accepted, rejectedRuns: (unchanged?.rejectedRuns ?? 0) + Number(rejected),
  };
}

export function knowledge(records: Observation[]): Knowledge {
  const previous = new Map<string, History>();
  const active = new Set<string>();
  const preferences: Knowledge["preferences"] = new Map();
  const files: Knowledge["files"] = new Map();
  for (const record of records) {
    for (const edit of record.run?.files ?? []) files.set(edit.path, { commit: record.commit, from: edit.from, to: edit.to });
    const present = new Set<string>();
    const rejected = new Set(record.run?.rejected);
    for (const item of record.issues) {
      present.add(item.id);
      active.add(item.id);
      previous.set(item.id, updateHistory(item, previous.get(item.id), record, rejected.has(item.id)));
    }
    for (const id of active) {
      const past = previous.get(id)!;
      if (record.complete && !present.has(id)) {
        active.delete(id);
        past.closed = true;
        delete past.accepted;
      }
    }
    const decision = record.decision;
    if (!decision) continue;
    if ("path" in decision) {
      if (decision.kind === "forget") preferences.delete(decision.path);
      else preferences.set(decision.path, { digest: decision.digest, reason: decision.reason });
    } else {
      const past = previous.get(decision.id);
      if (past && present.has(decision.id) && past.last.severity !== "high") {
        past.accepted = decision.kind === "accept" ? decision.reason : undefined;
      }
    }
  }
  return { previous, preferences, files };
}

// An exact restoration is a reason to investigate before repeating a
// cleanup. A subsequent edit with different content has an unknown effect.
export function fileHistory(memory: Knowledge, current: Analysis) {
  const skipped = new Set(current.skipped);
  const reverted: { path: string; commit: string }[] = [];
  let retained = 0, modified = 0, unknown = 0;
  for (const [path, item] of memory.files) {
    const digest = current.digests.get(path) ?? null;
    if (skipped.has(path)) unknown++;
    else if (digest === item.to) retained++;
    else if (digest === item.from) reverted.push({ path, commit: item.commit });
    else modified++;
  }
  return { retained, modified, reverted, unknown };
}

export function preferences(memory: Knowledge, current: Analysis) {
  return [...memory.preferences].filter(([path, item]) => current.digests.get(path) === item.digest)
    .map(([path, item]) => ({ path, reason: item.reason }));
}

export function disposition(item: Signal, current: Analysis, memory: Knowledge) {
  const past = memory.previous.get(item.id!);
  const unchanged = past && !past.closed && (past.accepted || past.rejectedRuns) &&
    past.last.evidence === recordIssue(item, current).evidence ? past : undefined;
  const accepted = unchanged?.accepted;
  const recurrences = (past?.recurrences ?? 0) + Number(!!past?.closed);
  return {
    status: accepted ? "accepted" : recurrences ? "recurring" : "open", accepted,
    firstSeen: past?.firstSeen, lastSeen: past?.lastSeen,
    observations: past?.observations ?? 0, recurrences, rejectedRuns: unchanged?.rejectedRuns ?? 0,
  };
}

export function publicIssue(item: Signal) {
  const { id, rule, path, line, endLine, size, related, message, severity } = item;
  return {
    id, rule, ...classify(item), severity, path, line, endLine, size, related, message,
    objective: `${size === undefined ? "resolve" : "reduce"}:${id}`,
  };
}

export function backlog(current: Analysis, scope: Scope, memory: Knowledge) {
  const open = current.signals.map(item => ({
    ...publicIssue(item), ...disposition(item, current, memory), commits: scope.touches.get(item.path) ?? 0,
  }));
  const live = new Set(open.map(item => item.id));
  const missing = [...memory.previous.values()].filter(past => !live.has(past.last.id)).map(past => {
    const { evidence: _, ...issue } = past.last;
    return {
      ...issue, ...classify(issue), firstSeen: past.firstSeen, lastSeen: past.lastSeen,
      observations: past.observations, recurrences: past.recurrences,
      status: current.skipped.length ? "unobserved" : "resolved",
    };
  });
  open.sort((a, b) => Number(!!a.accepted) - Number(!!b.accepted) || rank[b.severity] - rank[a.severity] ||
    b.recurrences - a.recurrences || rank[b.confidence] - rank[a.confidence] ||
    rank[a.risk] - rank[b.risk] || b.commits - a.commits || a.path.localeCompare(b.path) || a.line - b.line);
  return [...open, ...missing];
}

export function impact(records: Observation[], current: Analysis, repository: Knowledge) {
  const active = new Map(current.signals.map(item => [item.id, item]));
  const runs = records.filter(r => r.run);
  let commits = 0, calls = 0, tokens = 0, rejections = 0;
  // A problem fixed twice earns at most one retained improvement. Compare
  // against the most recent outcome for each ID at the observed tip.
  const results = new Map<string, number>();
  for (const { run } of runs) {
    if (!run) continue;
    commits += run.commits;
    calls += run.calls;
    tokens += run.tokens;
    rejections += run.rejections;
    for (const id of run.removed) results.set(id, 0);
    for (const item of run.reduced) results.set(item.id, item.size);
  }
  let retained = 0, regressed = 0, unknown = 0;
  for (const [id, size] of results) {
    const item = active.get(id);
    if (!item && (current.skipped.length || !repository.previous.has(id))) unknown++;
    else if (!item || (size > 0 && item.size !== undefined && item.size <= size)) retained++;
    else regressed++;
  }
  return {
    runs: runs.length, commits, calls, tokens, rejections, retained, regressed, unknown,
    files: fileHistory(repository, current),
    tokensPerRetained: retained ? Math.round(tokens / retained) : null,
  };
}
