import type { DriftlockConfig } from "../config-loader";
import type { Focus } from "../plan/plan-utils";
import type { Signal } from "../scan/signals";
import type { ParsedPlan, PlanItem } from "../types/orchestrator.types";

export type Objective = { kind: "resolve" | "reduce"; target: Signal };

export function enabledChecks(config: DriftlockConfig): string[] {
  const stages: string[] = (["build", "lint", "test"] as const).filter(name => config.qualityGate[name].enabled);
  if (config.qualityGate.step) stages.unshift("step");
  return stages;
}

const normalize = (file: string) => file.replace(/^\.\//, "");

export function supports(target: Signal, action: PlanItem) {
  const allowed = new Set(action.filesInvolved.map(normalize));
  const locations = [target, ...(target.related ? [target.related] : [])];
  return locations.some(loc => allowed.has(loc.path)) && action.supportiveEvidence.some(claim =>
    locations.some(loc => {
      if (normalize(claim.path) !== loc.path) return false;
      if (target.rule === "large-file") return true;
      const end = loc === target ? target.endLine ?? loc.line : loc.line;
      return claim.startLine <= end && claim.endLine >= loc.line;
    })
  );
}

export function acceptanceDirective(text: string) {
  const match = /^(resolve|reduce|check)\s*:([\s\S]*)$/i.exec(text.trim());
  if (match) return { kind: match[1].toLowerCase(), id: match[2].trim() };
}

// Reserve three literal acceptance prefixes within the v2 plan contract.
// Never interpret model-supplied text as command lines or file selectors.
export function objectives(plan: ParsedPlan, focus: Focus | undefined, config: DriftlockConfig): Objective[] {
  const goals = new Map<string, Objective>();
  const targets = new Map(focus?.targets?.map(item => [item.id, item]));
  const checks = enabledChecks(config);
  for (const item of plan.plan) {
    for (const text of item.acceptance) {
      const entry = acceptanceDirective(text);
      if (!entry) continue;
      const { kind, id } = entry;
      if (kind === "check") {
        if (!checks.includes(id)) throw new Error(`Unknown or disabled project check: ${id}`);
        continue;
      }
      const target = targets.get(id);
      if (!target) throw new Error(`Unknown or stale finding: ${id}. Use an ID from scan_leads.`);
      if (!supports(target, item)) {
        throw new Error(`Finding ${id} requires evidence overlapping its location and permitted paths for the action.`);
      }
      if (kind === "reduce" && target.size === undefined) {
        throw new Error(`Finding ${id} has no measurable size. Use resolve instead.`);
      }
      if (goals.has(id)) throw new Error(`Duplicate objective for finding ${id}.`);
      goals.set(id, { kind: kind === "reduce" ? kind : "resolve", target });
    }
  }
  return [...goals.values()];
}
