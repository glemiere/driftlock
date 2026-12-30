import schema from "../../../assets/schemas/campaign.schema.json";
import type { DriftlockConfig } from "../config-loader";
import { buildPlan } from "../plan/build-plan";
import { createPlanContext, selectAuditors } from "../plan/planner";
import type { Focus } from "../plan/plan-utils";
import type { Scope } from "../scan/repository";
import { independentReview } from "../utils/reviewer";
import { evidenceBlock, relativePaths } from "../utils/prompt";
import {
  resolveAuditorModel, resolveAuditorReasoning, resolveValidatorModel, resolveValidatorReasoning,
} from "../utils/model-resolver";
import { checkCampaign } from "./campaign";
import { enabledChecks } from "./objectives";

const instructions = [
  "Design a coordinated, incremental refactoring of the existing repository. Read only.",
  "Copy the requested goal. Inventory concrete callers, conflicting implementations and distinguishing behavior using observed paths.",
  "Choose an existing canonical implementation when justified. Otherwise use an empty canonical path.",
  "Define small, ordered milestones that each leave the project working and can be independently committed.",
  "Preserve differences intentionally. Migrate callers before deleting obsolete code. Protect the result against recurrence.",
  "Use only enabled auditor names, exact files in scope and existing host checks. Give each milestone at least one literal check:<name>, resolve:<id> or reduce:<id> acceptance entry.",
  "Explain behavioral acceptance in additional plain language. Allow up to five acceptance entries per milestone.",
  "Do not copy source, command output or sensitive data into the inventory. If unsafe or unsupported return no milestones.",
].join("\n");

export async function designCampaign(
  goal: string, owner: string, config: DriftlockConfig, scope: Scope, focus: Focus
) {
  const cwd = process.cwd();
  const context = await createPlanContext(config);
  const limits = evidenceBlock("campaign_context", {
    goal, head: scope.head, paths: scope.paths, excluded: relativePaths(cwd, config.exclude),
    auditors: selectAuditors(config), checks: enabledChecks(config), leads: focus.hints,
  });
  const { plan } = await buildPlan({
    workingDirectory: cwd, auditorName: owner, auditorPath: config.auditors[owner].path,
    planFormatter: [instructions, limits].join("\n"), planSchema: schema, coreContext: context.coreContext,
    model: resolveAuditorModel(config, owner), reasoning: resolveAuditorReasoning(config, owner),
    excludePaths: config.exclude, turnTimeoutMs: config.turnTimeoutMs,
  });
  const spec = checkCampaign(plan, scope, config, focus.targets ?? []);
  if (spec.goal !== goal || !spec.inventory.length) throw new Error("Campaign needs the original goal and an observed inventory.");
  const verdict = await independentReview({
    model: resolveValidatorModel(config, owner, "plan"), reasoning: resolveValidatorReasoning(config, owner, "plan"),
    turnTimeoutMs: config.turnTimeoutMs, workingDirectory: cwd, validateSchemaPath: context.validateSchemaPath,
  }, [
    context.coreContext,
    "Read only. Independently verify the inventory, compatibility assumptions, dependency order, scope and acceptance of each milestone.",
    "Require a coherent path to the requested goal, independently green commits and protection against recurrence. Reject speculation or a larger rewrite than necessary.",
    limits, evidenceBlock("campaign_proposal", spec),
  ].join("\n"), "campaign-review");
  if (verdict.verdict !== "approved") throw new Error("Campaign not approved: " + verdict.reason);
  return spec;
}
