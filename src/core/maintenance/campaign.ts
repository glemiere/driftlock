import schema from "../../../assets/schemas/campaign.schema.json";
import { validateAgainstSchema } from "../../utils/schema-validator";
import type { DriftlockConfig } from "../config-loader";
import { git } from "../git/git-cli";
import type { GitContext } from "../git/git-manager";
import type { CommittedPlanSummary } from "../orchestrator";
import { checkPath, inFocus, type Focus } from "../plan/plan-utils";
import { fingerprint, type Signal } from "../scan/signals";
import type { Scope } from "../scan/repository";
import { acceptanceDirective, enabledChecks } from "./objectives";
import { recentRecords, writeRecord } from "./storage";
import type { ChangeHistory } from "./history";
import type { Outcome, OutcomeTracker } from "./outcomes";

type Milestone = { auditor: string; objective: string; files: string[]; acceptance: string[] };
type CampaignSpec = {
  goal: string;
  canonical: string;
  inventory: { path: string; observation: string }[];
  milestones: Milestone[];
};

type Completed = { commit: string; tree: string; objectives: Outcome["objectives"] };
const risks = ["low", "medium", "high"] as const;
type Risk = typeof risks[number];
type Checkpoint = {
  version: 1; branch: string; base: string; paths: string[]; policy: string;
  spec: CampaignSpec; completed: Completed[]; maxRisk: Risk;
};

function checkAcceptance(stage: Milestone, checks: string[], targets?: Map<string, Signal>) {
  let measurable = false;
  for (const text of stage.acceptance) {
    if (/^reproduce\s*:/i.test(text)) throw new Error("Use the harden workflow for reproductions.");
    const entry = acceptanceDirective(text);
    if (!entry) continue;
    const { kind, id } = entry;
    if (kind === "check") {
      if (!checks.includes(id)) throw new Error("Unknown or disabled campaign check: " + text);
    } else if (targets) {
      const issue = targets.get(id);
      if (!issue || !stage.files.includes(issue.path)) throw new Error("Unknown or out-of-scope campaign finding: " + id);
      if (kind === "reduce" && issue.size === undefined) throw new Error("Campaign finding has no measurable size: " + id);
    }
    measurable = true;
  }
  if (!measurable) throw new Error("Each milestone requires a host check or finding objective.");
}

export function checkCampaign(value: unknown, scope: Scope, config: DriftlockConfig, findings?: Signal[]): CampaignSpec {
  validateAgainstSchema(value, schema, { schemaName: "Campaign" });
  const spec = value as CampaignSpec;
  if (!spec.milestones.length) throw new Error("No safe campaign milestones were proposed. Narrow the goal or use an explicit plan.");
  if (!spec.goal.trim() || JSON.stringify(spec).length > 24000) throw new Error("Expected a concise campaign with a nonempty goal.");
  const file = (name: string) => {
    const normalized = checkPath(name, process.cwd(), config.exclude);
    if (!inFocus(normalized, { paths: scope.paths })) throw new Error("Campaign file outside the selected scope: " + name);
    return normalized;
  };
  const allowed = new Set(scope.files);
  const checks = enabledChecks(config);
  // A resumed campaign was validated against its original base. Its completed
  // objectives can already be absent. The active plan is checked again at HEAD.
  const targets = findings && new Map(findings.map(item => [item.id!, item]));
  for (const item of spec.inventory) {
    item.path = file(item.path);
    if (!allowed.has(item.path) || !item.observation.trim()) throw new Error("Invalid inventory evidence: " + item.path);
  }
  for (const stage of spec.milestones) {
    if (!config.auditors[stage.auditor]?.enabled) throw new Error("Unknown or disabled campaign auditor: " + stage.auditor);
    if (!stage.objective.trim() || stage.acceptance.some(entry => !entry.trim())) throw new Error("Give each milestone an objective and acceptance checks.");
    stage.files = [...new Set(stage.files.map(file))];
    stage.acceptance = stage.acceptance.map(entry => entry.trim());
    checkAcceptance(stage, checks, targets);
  }
  if (spec.canonical) {
    spec.canonical = file(spec.canonical);
    if (!allowed.has(spec.canonical) && !spec.milestones.some(item => item.files.includes(spec.canonical))) {
      throw new Error("The canonical implementation must exist or be included in the campaign.");
    }
  }
  return spec;
}

export async function readCheckpoint(cwd: string, branch: string) {
  if (!/^driftlock\/\d{8}-\d{6}-[a-f0-9]{8}$/.test(branch)) throw new Error("Use a local Driftlock branch name for --resume.");
  const entries = await recentRecords(cwd, "campaigns") as Checkpoint[];
  const saved = entries.find(item => item?.version === 1 && item.branch === branch);
  if (!saved || !risks.includes(saved.maxRisk) || !Array.isArray(saved.paths) || !saved.paths.every(file => typeof file === "string") ||
    !Array.isArray(saved.completed) || !saved.completed.length || !saved.completed.every(validCommit)) {
    throw new Error("No verified campaign checkpoint for " + branch);
  }
  const head = await git(cwd, ["rev-parse", "--verify", "refs/heads/" + branch]);
  if (head.trim() !== saved.completed[saved.completed.length - 1].commit) {
    throw new Error("Campaign branch moved since its last verified checkpoint.");
  }
  return saved;
}

function validCommit(item: Completed) {
  const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
  return item && oid.test(item.commit) && oid.test(item.tree) && Array.isArray(item.objectives) &&
    item.objectives.every(goal => goal && typeof goal.id === "string" && typeof goal.rule === "string" &&
      (goal.kind === "reduce" || goal.kind === "resolve") && Number.isSafeInteger(goal.to));
}

export class Campaign {
  private readonly policy: string;
  private readonly completed: Completed[];
  readonly maxRisk: Risk;
  constructor(
    readonly spec: CampaignSpec, private readonly scope: Scope, config: DriftlockConfig,
    readonly saved?: Checkpoint, maxRisk: Risk = "medium"
  ) {
    const policy = (risk: Risk) => fingerprint(JSON.stringify([config, scope.paths, spec, risk]));
    this.completed = saved?.completed ?? [];
    if (saved && (scope.head !== saved.base || saved.policy !== policy(saved.maxRisk))) {
      throw new Error("Campaign base, scope or configuration changed. Return to the original base or start a new campaign.");
    }
    // A fresh invocation may tighten the original ceiling, never widen it.
    this.maxRisk = saved && risks.indexOf(saved.maxRisk) < risks.indexOf(maxRisk) ? saved.maxRisk : maxRisk;
    this.policy = policy(this.maxRisk);
    if (this.done) throw new Error("Campaign is already complete.");
  }

  get done() { return this.completed.length >= this.spec.milestones.length; }
  get remaining() { return this.spec.milestones.slice(this.completed.length).map(item => item.auditor); }
  get tip() { return this.completed[this.completed.length - 1]?.commit; }

  focus(boundary: Focus): Focus {
    const { goal, inventory, canonical, milestones } = this.spec;
    const index = this.completed.length;
    const { files, objective, acceptance } = milestones[index];
    return {
      ...boundary, request: {
        workflow: "refactor", milestone: {
          goal, inventory, canonical, files, objective, acceptance, index: index + 1, count: milestones.length,
          completed: milestones.slice(0, index).map(item => item.objective),
        }
      },
    };
  }

  async checkpoint(cwd: string, ctx: GitContext, plan: CommittedPlanSummary) {
    if (!plan.commit || !plan.tree || !plan.outcome || !ctx.branch || !ctx.originalHead || plan.commit !== ctx.expectedHead) {
      throw new Error("Missing verified campaign commit.");
    }
    this.completed.push({ commit: plan.commit, tree: plan.tree, objectives: plan.outcome.objectives });
    const record: Checkpoint = {
      version: 1, branch: ctx.branch, base: ctx.originalHead, paths: this.scope.paths,
      spec: this.spec, policy: this.policy, completed: this.completed, maxRisk: this.maxRisk,
    };
    await writeRecord(cwd, "campaigns", record);
  }

  // Reconstruct the exact reversal guard and earned objectives from checked
  // commits. Never accept an arbitrary stage number or a branch with extra work.
  async restore(cwd: string, history: ChangeHistory, tracker: OutcomeTracker) {
    if (!this.saved) return;
    let parent = this.saved.base;
    history.trees.add((await git(cwd, ["rev-parse", parent + "^{tree}"])).trim());
    for (const item of this.completed) {
      const proof = await git(cwd, ["show", "-s", "--no-show-signature", "--format=%T %P", item.commit, "--"]);
      if (proof.trim() !== item.tree + " " + parent) throw new Error("Campaign commit history changed.");
      await history.inspect(cwd, parent, item.tree);
      history.committed(item.tree);
      history.trees.add(item.tree);
      tracker.protect(item.objectives);
      parent = item.commit;
    }
  }
}
