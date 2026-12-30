import { detectSignals, fingerprint, isSourceFile, testFile, type Signal } from "./signals";
import { compareSignals, renameMap } from "./compare";
import type { Sources } from "./repository";

export type Analysis = {
  signals: Signal[];
  productionLines: number;
  digests: Map<string, string>;
  skipped: string[];
};

export function analyze({ files, skipped }: Sources): Analysis {
  return {
    signals: detectSignals(files),
    productionLines: files.reduce((total, file) => !isSourceFile(file.path) || testFile(file.path)
      ? total : total + file.text.split("\n").filter(line => line.trim()).length, 0),
    digests: new Map(files.map(file => [file.path, fingerprint(file.text)])),
    skipped,
  };
}

export function compareAnalysis(current: Analysis, base: Analysis) {
  const moved = renameMap(current.digests, base.digests);
  const delta = compareSignals(current.signals, base.signals, moved);
  // Losing visibility is not evidence of a resolution.
  const skipped = new Set(current.skipped);
  const resolved = delta.resolved.filter(item =>
    !skipped.has(item.path) && !(item.related && skipped.has(item.related.path))
  );
  return { ...delta, resolved, unobserved: delta.resolved.length - resolved.length };
}

export function describeChange(item: Signal, prior?: Signal): Signal {
  if (prior?.size === undefined || item.size === undefined) return item;
  const verb = prior.size < item.size ? "Grew" : "Reduced";
  return { ...item, previousSize: prior.size, message: `${verb} from ${prior.size} to ${item.size}. ${item.message}` };
}
