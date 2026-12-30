import { cloneWindows, isCopy, type Signal } from "./signals";

type FindingPair = { before: Signal; after: Signal };
type Comparison = {
  introduced: Signal[];
  resolved: Signal[];
  retained: FindingPair[];
  increased: FindingPair[];
  reduced: FindingPair[];
};

// Worktree comparisons include untracked files, so Git's rename detection
// alone cannot pair all moves. Only infer a rename for byte-identical content.
export function renameMap(current: Map<string, string>, baseline: Map<string, string>) {
  const removed = new Map<string, string[]>();
  const moved = new Map<string, string>();
  for (const [path, digest] of baseline) {
    if (!current.has(path)) append(removed, digest, path);
  }
  for (const [path, digest] of current) {
    if (baseline.has(path)) continue;
    const origin = removed.get(digest)?.pop();
    if (origin) moved.set(path, origin);
  }
  return moved;
}

function append<T>(map: Map<string, T[]>, key: string, value: T) {
  const entries = map.get(key);
  if (entries) entries.push(value);
  else map.set(key, [value]);
}

function indexBaseline(baseline: Signal[], hasMoves: boolean) {
  const exact = new Map<string, Signal[]>();
  const locations = new Map<string, Signal[]>();
  const copies = new Map<string, Signal[]>();
  for (let i = baseline.length - 1; i >= 0; i--) {
    const item = baseline[i];
    append(exact, item.path + "\0" + item.fingerprint, item);
    if (hasMoves) append(locations, [item.path, item.rule, item.line].join("\0"), item);
    if (isCopy(item)) append(copies, item.fingerprint, item);
  }
  return { exact, locations, copies };
}

// Always reserve exact matches first. A third copy must not displace one of
// the original copies. Each old instance can pay for at most one new instance.
function matchSignals(current: Signal[], baseline: Signal[], moved: Map<string, string>) {
  const available = new Set(baseline);
  const matched = new Map<Signal, Signal>();
  if (!available.size || !current.length) return { available, matched };
  function take(index: Map<string, Signal[]>, key: string, after: Signal) {
    const list = index.get(key);
    while (list?.length) {
      const before = list.pop()!;
      if (available.delete(before)) {
        matched.set(after, before);
        return true;
      }
    }
    return false;
  }
  const { exact, locations, copies } = indexBaseline(baseline, moved.size > 0);
  for (const item of current) {
    if (take(exact, item.path + "\0" + item.fingerprint, item)) continue;
    const old = moved.get(item.path);
    if (old && !isCopy(item)) take(locations, [old, item.rule, item.line].join("\0"), item);
  }
  for (const item of current) {
    if (!matched.has(item) && isCopy(item)) take(copies, item.fingerprint, item);
  }
  // Removing the first line changes the first window, but a retained window
  // still identifies the clone. Keep the index proportional to the input.
  const windows = new Map<string, Signal[]>();
  for (const item of available) {
    if (item[cloneWindows]) for (const key of new Set(item[cloneWindows])) append(windows, key, item);
  }
  for (const item of current) {
    if (!matched.has(item) && item[cloneWindows]) {
      for (const key of item[cloneWindows]) if (take(windows, key, item)) break;
    }
  }
  return { available, matched };
}

export function compareSignals(current: Signal[], baseline: Signal[], moved = new Map<string, string>()): Comparison {
  const { available, matched } = matchSignals(current, baseline, moved);
  const result: Comparison = { introduced: [], resolved: [...available], retained: [], increased: [], reduced: [] };
  for (const after of current) {
    const before = matched.get(after);
    if (!before) {
      result.introduced.push(after);
      continue;
    }
    const pair = { before, after };
    result.retained.push(pair);
    if (before.size === undefined || after.size === undefined) continue;
    if (before.size > after.size) result.reduced.push(pair);
    if (before.size < after.size) {
      result.increased.push(pair);
      result.introduced.push(after);
    }
  }
  return result;
}
