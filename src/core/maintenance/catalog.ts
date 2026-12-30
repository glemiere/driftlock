import { testFile, type Signal } from "../scan/signals";

type Level = "low" | "medium" | "high";
type Rule = { vertical: string; auditor: string; confidence: Level; risk: Level };

// Risk here is a triage estimate. Verification still evaluates the risk of
// the proposed edit independently of the signal's severity or this estimate.
function role(vertical: string, auditor: string, confidence: Level, risk: Level): Rule {
  return { vertical, auditor, confidence, risk };
}
const rules: Record<string, Rule> = {
  "merge-conflict": role("correctness", "quality", "high", "medium"),
  suppression: role("verification", "verification", "high", "low"),
  "duplicate-block": role("consolidation", "consolidation", "high", "medium"),
  "large-file": role("simplification", "complexity", "low", "medium"),
};

export const backlogVerticals = [...new Set(Object.values(rules).map(rule => rule.vertical))].sort();

export function classify(signal: Pick<Signal, "rule">): Rule {
  return rules[signal.rule] ?? role("consistency", "consistency", "low", "medium");
}

const shared: Record<string, string[]> = {
  quality: ["verification", "correctness"],
  reliability: ["correctness"],
  consistency: ["consolidation", "verification"],
  modularity: ["consolidation", "simplification"],
  security: ["verification"],
  performance: ["simplification"],
  deletion: ["simplification"],
};

export function affinity(auditor: string, signal: Signal): number {
  if (!auditor) return 0;
  const { vertical, auditor: primary } = classify(signal);
  if (auditor === primary) return 3;
  return shared[auditor]?.includes(vertical) ? 1 : 0;
}

const interests: Record<string, RegExp> = {
  verification: /(?:^|\/)fixtures?\//i,
  security: /auth|permission|session|account|access|credential|privacy|token|identity|policy|upload|secret|storage/i,
  performance: /cache|batch|fetch|queries|render|stream|loop|indexer|queue|search/i,
  reliability: /retry|timeout|stream|process|connection|transaction|job|worker|rollback|queue|cleanup|resource/i,
  modularity: /(?:^|\/)(?:index\.|packages?\/|core\/|shared\/|adapters?\/|domain\/)/i,
  dependency: /package\.json|requirements|cargo\.toml|pom\.xml|go\.mod|gemfile|lock/i,
  consistency: /schema|config|validator|format|types|model|contract|rules/i,
  deletion: /legacy|obsolete|deprecated|unused|old|backup/i,
  consolidation: /util|common|helper|formatter|mapping|parser|transform/i,
};

export function relevantPath(auditor: string, path: string) {
  if (auditor === "verification" && testFile(path)) return 1;
  return Number(!!interests[auditor]?.test(path));
}
