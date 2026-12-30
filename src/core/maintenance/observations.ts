import { git } from "../git/git-cli";
import { fingerprint, isCopy, type Signal } from "../scan/signals";
import type { Analysis } from "../scan/analysis";
import type { Scope } from "../scan/repository";
import { relativePaths } from "../utils/prompt";
import { recentRecords, writeRecord } from "./storage";

export type Recorded = Pick<Signal, "rule" | "path" | "line" | "severity" | "size" | "related"> & {
  id: string;
  evidence: string;
};
export type Decision =
  | { kind: "accept"; id: string; reason: string }
  | { kind: "reopen"; id: string }
  | { kind: "prefer"; path: string; digest: string; reason: string }
  | { kind: "forget"; path: string };

type RunRecord = {
  base: string;
  commits: number;
  tokens: number;
  calls: number;
  rejections: number;
  rejected?: string[];
  removed: string[];
  reduced: { id: string; size: number }[];
  files?: { path: string; from: string | null; to: string | null }[];
};

export type Observation = {
  version: 1;
  profile: string;
  commit: string;
  at: string;
  issues: Recorded[];
  complete: boolean;
  decision?: Decision;
  run?: RunRecord;
};

export function profile(cwd: string, scope: Pick<Scope, "paths">, exclude: string[]) {
  const paths = scope.paths.includes(".") ? [] : [...scope.paths].sort();
  return fingerprint("driftlock-v1", JSON.stringify([paths, relativePaths(cwd, exclude).sort()]));
}

export function recordIssue(item: Signal, current: Analysis): Recorded {
  const { rule, path, line, severity, size, related } = item;
  const paths = related ? [path, related.path] : [path];
  if (isCopy(item)) paths.sort();
  const evidence = fingerprint(item.fingerprint, ...paths.flatMap(name => [name, current.digests.get(name) ?? ""]));
  return { id: item.id!, rule, path, line, severity, size, related, evidence };
}

export function snapshot(profile: string, commit: string, current: Analysis): Observation {
  return {
    version: 1, profile, commit, at: new Date().toISOString(),
    issues: current.signals.map(item => recordIssue(item, current)),
    complete: !current.skipped.length,
  };
}

export function remember(cwd: string, item: Observation) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(item.commit)) throw new Error("Expected a pinned commit for learning.");
  return writeRecord(cwd, "observations", item);
}

function validDecision(choice: Decision) {
  switch (choice.kind) {
    case "reopen": return typeof choice.id === "string";
    case "forget": return typeof choice.path === "string";
    case "accept": return typeof choice.id === "string" && typeof choice.reason === "string";
    case "prefer": return typeof choice.path === "string" && typeof choice.digest === "string" && typeof choice.reason === "string";
    default: return false;
  }
}

function validRun(value: RunRecord) {
  if (value.rejected && (!Array.isArray(value.rejected) || !value.rejected.every(id => typeof id === "string"))) return false;
  if (value.files && (!Array.isArray(value.files) || !value.files.every(item =>
    item && typeof item.path === "string" && [item.from, item.to].every(d => d === null || typeof d === "string")))) return false;
  return [value.commits, value.tokens, value.calls, value.rejections].every(n => Number.isSafeInteger(n) && n >= 0) &&
    Array.isArray(value.removed) && value.removed.every(id => typeof id === "string") &&
    Array.isArray(value.reduced) && value.reduced.every(i => i && typeof i.id === "string" && Number.isSafeInteger(i.size));
}

function matches(value: unknown, key: string): value is Observation {
  const data = value as Observation;
  return data?.version === 1 && data.profile === key && typeof data.commit === "string" &&
    typeof data.at === "string" && typeof data.complete === "boolean" &&
    (!data.decision || validDecision(data.decision)) && (!data.run || validRun(data.run)) &&
    Array.isArray(data.issues) && data.issues.every(item => item && typeof item.id === "string" &&
      typeof item.evidence === "string" && typeof item.path === "string" && typeof item.rule === "string" &&
      ["high", "medium", "low"].includes(item.severity) && Number.isInteger(item.line) &&
      (!item.related || typeof item.related.path === "string"));
}

// A local audit branch is not evidence that a fix landed on the current
// branch. Only use records in the ancestry of the exact selected commit.
export async function readObservations(cwd: string, key: string, head: string | null) {
  if (!head) return [];
  const records = (await recentRecords(cwd, "observations")).filter((v): v is Observation => matches(v, key));
  if (!records.length) return [];
  const history = await git(cwd, ["rev-list", "--topo-order", "--max-count=50000", head, "--"]);
  const order = new Map(history.trim().split("\n").map((commit, index) => [commit, index]));
  return records.reverse().filter(item => order.has(item.commit))
    .sort((a, b) => order.get(b.commit)! - order.get(a.commit)! || a.at.localeCompare(b.at));
}
