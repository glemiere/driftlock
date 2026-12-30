import { readFile } from "node:fs/promises";
import { loadConfig } from "../../core/config-loader";
import { assertCleanWorkingTree } from "../../core/git/git-manager";
import { Campaign, checkCampaign, readCheckpoint } from "../../core/maintenance/campaign";
import { designCampaign } from "../../core/maintenance/design-campaign";
import { selectAuditors } from "../../core/plan/planner";
import { closeAccount } from "../../core/utils/codex-limits";
import { TurnBudget } from "../../core/utils/codex-turn";
import { checkModels } from "../../core/utils/model-check";
import { executeAudit, type AuditCommandOptions } from "./audit";
import { prepareFocus } from "./review";
import { plain } from "./scan";

type Options = AuditCommandOptions & { goal?: string; resume?: string; planOnly?: boolean };

export async function runRefactorCommand(file: string | undefined, options: Options) {
  const started = Date.now();
  const { goal, resume, planOnly, maxRisk, maxCommits } = options;
  if ([file, goal, resume].filter(Boolean).length !== 1 || (goal && !goal.trim())) {
    throw new Error("Choose a campaign JSON file, --goal <text> or --resume <branch>.");
  }
  if (resume && options.path) throw new Error("Resume uses the original scope. Omit --path.");
  const cwd = process.cwd();
  const config = await loadConfig({ mode: planOnly ? "review" : "audit", pullRequest: !!options.pr });
  if (!planOnly) await assertCleanWorkingTree(cwd);
  const saved = resume ? await readCheckpoint(cwd, resume) : undefined;
  const path = saved?.paths ?? options.path;
  const { scope, focus, leads, empty } = await prepareFocus({
    path, workflow: "refactor", exclude: config.exclude,
  });
  if (empty || !scope.head) throw new Error("Choose a nonempty scope with a committed base.");
  const budget = new TurnBudget(options.maxTurns ?? 60);
  try {
    const specification = async () => {
      if (saved) return checkCampaign(saved.spec, scope, config);
      if (file) {
        const value = JSON.parse(await readFile(file, "utf8"));
        return checkCampaign({ inventory: [], canonical: "", ...value }, scope, config, focus.targets ?? []);
      }
      const owner = config.auditors.modularity?.enabled ? "modularity" : selectAuditors(config)[0];
      await checkModels(budget, config, [owner], "review", msg => console.error(plain(msg)));
      return budget.run(() => designCampaign(goal!, owner, config, scope, leads?.focus(owner) ?? focus));
    };
    const spec = await specification();
    const campaign = new Campaign(spec, scope, config, saved, maxRisk);
    if (planOnly) {
      console.log(JSON.stringify(spec, null, 2));
      return;
    }
    await assertCleanWorkingTree(cwd);
    await executeAudit({
      config, options: { ...options, path, workflow: "refactor" }, auditors: campaign.remaining,
      runOptions: { focus, leads, campaign, maxRisk: campaign.maxRisk, maxCommits }, expectedHead: scope.head, started, budget,
    });
  } finally {
    closeAccount(budget);
  }
}
