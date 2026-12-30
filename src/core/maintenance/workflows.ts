import type { DriftlockConfig } from "../config-loader";
import type { Focus } from "../plan/plan-utils";
import type { ParsedPlan } from "../types/orchestrator.types";
import { objectives, supports, type Objective } from "./objectives";
import { classify } from "./catalog";
import { testFile } from "../scan/signals";

export type Workflow = "prevent" | "clean" | "harden" | "refactor";
export type Request = {
  workflow?: Workflow;
  issue?: string;
  milestone?: {
    goal: string;
    inventory: { path: string; observation: string }[];
    canonical: string;
    index: number;
    count: number;
    objective: string;
    files: string[];
    acceptance: string[];
    completed: string[];
  };
};

const defaults = {
  clean: ["deletion", "consolidation", "complexity", "consistency", "verification"],
  harden: ["quality", "verification", "reliability", "security"],
};
const instructions: Record<Workflow, string> = {
  prevent: "Investigate newly introduced or worsened behavior in the change set. Compare with the pinned base. Ignore unrelated old issues.",
  clean: "Only propose one LOW-risk, behavior-preserving cleanup. Remove, reuse, consolidate or simplify. Cite a resolve: or reduce: objective. Without an issued finding, require check:<name> and an actual reduction in nonblank production source lines. Preserve tests and checks.",
  harden: "Propose one action in exactly two steps. Use acceptance entries reproduce:<test-file> and check:test. First add a failing behavioral assertion in that test file only. The host must observe an assertion failure against unchanged production code. Then correct the implementation without touching tests. Both steps are reviewed. Preserve the original test command.",
  refactor: "Complete only the current campaign milestone. Its files are the entire edit boundary. Inspect the canonical implementation and caller differences. Keep earlier milestones working. Include all required acceptance entries verbatim. Keep this commit independently safe and testable.",
};

export function workflowInstructions(request?: Request) {
  if (!request) return "";
  return [
    request.workflow && instructions[request.workflow],
    request.issue && "A single finding was selected. Address it with an issued objective. If unsafe, explain why it is blocked.",
  ].filter(Boolean).join("\n");
}

export function selectedAuditors(
  names: string[], explicit: boolean, focus: Focus, order?: (names: string[]) => string[]
) {
  const { workflow, issue } = focus.request ?? {};
  if (issue) {
    const target = focus.targets?.find(s => s.id === issue);
    if (!target) throw new Error("Unknown, accepted or out-of-scope issue. Check driftlock backlog or scan.");
    if (explicit && names.length !== 1) throw new Error("Choose one auditor for a selected issue.");
    if (explicit) return names;
    const primary = classify(target).auditor;
    if (!names.includes(primary)) throw new Error(`Enable ${primary} or select one enabled auditor for this issue.`);
    return [primary];
  }
  if (explicit) return names;
  const pool = workflow === "clean" || workflow === "harden" ? defaults[workflow].filter(n => names.includes(n)) : names;
  if (!pool.length) throw new Error("No enabled auditors for this workflow. Select an enabled auditor explicitly.");
  return order ? order(pool) : pool;
}

export function regressionTest(plan: ParsedPlan) {
  const entries = plan.plan[0].acceptance.filter(a => a.trim().startsWith("reproduce:"));
  if (entries.length !== 1) throw new Error("Harden requires one reproduce:<test-file> acceptance entry.");
  const file = entries[0].trim().slice("reproduce:".length).trim().replace(/^\.\//, "");
  const targets = plan.plan[0].filesInvolved.map(name => name.replace(/^\.\//, ""));
  if (!targets.includes(file) || !testFile(file) || !targets.some(name => !testFile(name))) {
    throw new Error("Name the regression test and a separate implementation file in filesInvolved.");
  }
  return file;
}

function checkCleanup(plan: ParsedPlan, focus: Focus | undefined, goals: Objective[], entries: string[]) {
  if (plan.plan.length !== 1 || plan.plan[0].risk !== "LOW") throw new Error("Clean requires a single LOW-risk action.");
  if (goals.length) return;
  const covered = focus?.targets?.find(target => supports(target, plan.plan[0]));
  if (covered) throw new Error(`Cleanup cites an existing finding. Include resolve:${covered.id} or an applicable reduction.`);
  if (!entries.some(a => a.startsWith("check:"))) {
    throw new Error("Name an issued finding or an enabled project check for a subtractive cleanup.");
  }
}

function checkHardening(plan: ParsedPlan, config: DriftlockConfig, entries: string[]) {
  if (!config.qualityGate.test.enabled || !entries.includes("check:test") ||
    plan.plan.length !== 1 || plan.plan[0].steps.length !== 2) {
    throw new Error("Harden requires an enabled test stage, check:test and one action with a reproduction step followed by the fix.");
  }
  regressionTest(plan);
}

export function checkWorkflow(
  plan: ParsedPlan, focus: Focus | undefined, config: DriftlockConfig, goals = objectives(plan, focus, config)
) {
  const { issue, workflow, milestone } = focus?.request ?? {};
  if (plan.disposition !== "propose") {
    if (plan.disposition === "clean" && (issue || milestone)) throw new Error("A requested objective remains. Resolve it or report a blocker.");
    return;
  }
  const entries = plan.plan.flatMap(item => item.acceptance.map(a => a.trim()));
  if (issue && (plan.plan.length !== 1 || !goals.some(goal => goal.target.id === issue))) {
    throw new Error(`Propose one action with resolve:${issue} or reduce:${issue} for the selected issue.`);
  }
  if (milestone) {
    const missing = milestone.acceptance.filter(entry => !entries.includes(entry));
    if (missing.length) throw new Error("Missing campaign acceptance entries: " + missing.join(", "));
  }
  if (workflow === "clean") checkCleanup(plan, focus, goals, entries);
  if (workflow === "harden") checkHardening(plan, config, entries);
  else if (entries.some(s => /^reproduce\s*:/i.test(s))) throw new Error("Use reproduce:<test-file> only with the harden workflow.");
}
