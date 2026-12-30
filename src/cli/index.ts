#!/usr/bin/env node

import { Command, InvalidArgumentError, Option } from "commander";
import { backlogVerticals } from "../core/maintenance/catalog";
import { runAuditCommand } from "./commands/audit";
import { runInitCommand } from "./commands/init";
import { runReviewCommand } from "./commands/review";
import { runScanCommand } from "./commands/scan";
import { runBacklogCommand, runHealthCommand, runLearnCommand } from "./commands/maintenance";
import { runRefactorCommand } from "./commands/refactor";
import { nextLocalTime, parseDuration, parseReserve } from "./commands/persist";

function count(max: number) {
  return (text: string) => {
    if (!/^[1-9]\d*$/.test(text) || Number(text) > max) {
      throw new InvalidArgumentError(`Expected an integer from 1 to ${max}.`);
    }
    return Number(text);
  };
}

const program = new Command()
  .name("driftlock")
  .description("Find new code drift, review evidence and apply small, verified fixes.")
  .showHelpAfterError()
  .addHelpText("after", `
Examples
  driftlock prevent --since origin/main
  driftlock health --since HEAD
  driftlock learn
  driftlock backlog --vertical consolidation
  driftlock clean --issue <id>
  driftlock harden quality --max-commits 1
  driftlock refactor --goal "Reuse the shared parser" --plan-only
  driftlock review complexity,quality --path src --format json > /tmp/review.json
  driftlock apply /tmp/review.json complexity
  driftlock persist --workflow clean --for 4h --reserve 20%
  driftlock audit consistency --max-commits 1 --no-pr`);

const paths = (command: Command) => command
  .option("--path <path>", "limit scope to a file or directory (repeatable)", (value: string, all: string[] = []) => [...all, value]);
const scope = (command: Command) => paths(command)
  .option("--since <ref>", "compare with a Git commit and focus on changed files");
const view = (command: Command) => paths(command)
  .addOption(new Option("--format <type>", "report format").choices(["text", "json"]).default("text"));
const auditors = (command: Command) => command
  .argument("[auditors]", "comma-separated auditor names (default: all enabled)");
const turns = (command: Command) => command
  .option("--max-turns <n>", "total Codex calls including validators and retries", count(10000), 60);
const execution = (command: Command) => turns(command)
  .addOption(new Option("--max-risk <risk>", "highest allowed plan risk (clean always requires low)")
    .choices(["low", "medium", "high"]).default(command.name() === "clean" ? "low" : "medium"))
  .option("--pr", "push and open a GitHub PR on success")
  .option("--no-pr", "keep commits local even if PRs are configured")
  .option("--debug", "write audit logs to a private temporary directory");

const offlineScan = (command: Command) => scope(command)
  .addOption(new Option("--format <type>", "report format").choices(["text", "json", "sarif", "html"]).default("text"))
  .addOption(new Option("--fail-on <level>", "exit 2 on findings at or above this severity").choices(["low", "medium", "high"]))
  .option("--limit <n>", "maximum findings in text output", count(50000), 15);
offlineScan(program.command("scan").description("Scan local source and Git history offline")).action(runScanCommand);
offlineScan(program.command("prevent").description("Gate new drift offline (defaults to --since HEAD --fail-on medium)"))
  .action(options => runScanCommand({ since: "HEAD", failOn: "medium", ...options }));

view(program.command("health").description("Compare maintenance indicators and retained improvements offline"))
  .option("--since <ref>", "compare with a Git commit")
  .addOption(new Option("--days <n>", "compare with the last commit before this many days ago").argParser(count(36500)).conflicts("since"))
  .action(runHealthCommand);

view(program.command("backlog").description("Rank current and remembered findings offline"))
  .option("--issue <id>", "look up one finding across all statuses")
  .addOption(new Option("--status <status>", "filter issues (default: open, or all with --issue)")
    .choices(["all", "open", "accepted", "recurring", "resolved", "unobserved"]))
  .addOption(new Option("--vertical <name>", "filter by area covered by the scanner").choices(backlogVerticals))
  .option("--limit <n>", "maximum issues returned", count(50000), 20)
  .action(runBacklogCommand);

view(program.command("learn").description("Remember findings and decisions for a clean commit locally"))
  .option("--accept <id>", "accept a finding while its evidence is unchanged")
  .option("--reopen <id>", "reopen an accepted finding")
  .option("--prefer <file>", "remember a canonical implementation")
  .option("--forget <file>", "clear a preferred implementation")
  .option("--reason <text>", "reason for accepting or preferring")
  .action(runLearnCommand);

turns(scope(auditors(program.command("review").description("Propose and validate plans in read-only Codex threads"))))
  .addOption(new Option("--workflow <name>", "review with workflow-specific requirements").choices(["prevent", "clean", "harden"]))
  .option("--issue <id>", "review one open issue")
  .option("--jobs <n>", "parallel reviewers", count(8), 2)
  .addOption(new Option("--format <type>", "report format").choices(["text", "json"]).default("text"))
  .action(runReviewCommand);

execution(program.command("apply").description("Revalidate and execute one plan from a clean review"))
  .argument("<report>", "JSON from driftlock review --format json")
  .argument("<auditor>", "one auditor from the report")
  .action((report, auditor, options) => runAuditCommand(auditor, { ...options, report }));

const fixes = (command: Command) => execution(scope(auditors(command)))
  .option("--issue <id>", "require a verified improvement for one open issue")
  .option("--max-commits <n>", "stop after this many commits", count(10000));

const workflow = (command: Command) => fixes(command)
  .addOption(new Option("--workflow <name>", "specialize the selected auditors").choices(["clean", "harden"]));

workflow(program.command("audit").description("Plan and apply fixes on a fresh Git branch"))
  .option("--rounds <n>", "maximum passes over selected auditors", count(100), 1)
  .action(runAuditCommand);

fixes(program.command("clean").description("Apply measured LOW-risk cleanup on a local branch"))
  .addHelpText("after", `
Examples
  driftlock clean deletion --max-commits 1
  driftlock clean --issue <id>
  driftlock clean consolidation,complexity --max-commits 1

Select a single issue for one verified improvement. Otherwise each selected
auditor may make one commit. Changes stay local unless you pass --pr.`)
  .action((list, options) => runAuditCommand(list, { ...options, workflow: "clean" }));

fixes(program.command("harden").description("Reproduce a defect with a test, then correct and verify it"))
  .addHelpText("after", `
  driftlock harden quality --path src --path tests --max-commits 1

Include the regression test and its implementation in scope. The configured
test command must pass before the reproduction and after the fix.`)
  .action((list, options) => runAuditCommand(list, { ...options, workflow: "harden" }));

execution(paths(program.command("refactor").description("Run a scoped multi-commit campaign")))
  .argument("[campaign]", "a JSON campaign file")
  .option("--goal <text>", "design and independently review a campaign from a goal")
  .option("--plan-only", "print validated campaign JSON and stop before branch creation")
  .option("--resume <branch>", "continue a verified checkpoint from the original base")
  .option("--max-commits <n>", "maximum milestones in this invocation", count(20))
  .addHelpText("after", `
  driftlock refactor --goal "Consolidate the parser" --plan-only > /tmp/campaign.json
  driftlock refactor /tmp/campaign.json --max-commits 1
  driftlock refactor --resume <branch>

Designing a campaign with --goal uses Codex. Validating a supplied JSON file
with --plan-only is offline. Resume from the original clean base.`)
  .action(runRefactorCommand);

workflow(program.command("persist").description("Keep fixing issues until a full pass makes no changes or a limit is reached"))
  .option("--worktree", "use a temporary linked checkout (requires checks that work in a fresh checkout)")
  .addOption(new Option("--for <duration>", "stop starting turns after this duration, e.g. 30m or 4h")
    .argParser(parseDuration).conflicts("until"))
  .addOption(new Option("--until <HH:MM>", "stop at the next occurrence of this local time")
    .argParser(text => nextLocalTime(text)).conflicts("for"))
  .option("--reserve <percent>", "check Codex plan usage before each turn, e.g. 20%", parseReserve)
  .option("--max-tokens <n>", "stop after this many reported input + output tokens", count(Number.MAX_SAFE_INTEGER))
  .addHelpText("after", `
Examples
  driftlock persist security
  driftlock persist complexity,modularity --for 3h --max-commits 10
  driftlock persist --until 08:00 --reserve 20% --max-turns 200

Runs locally unless --pr is passed. Active turns and verification may finish
after a limit. Use q to stop after the current auditor.`)
  .action((list, options) => runAuditCommand(list, {
    ...options, persist: true, deadline: options.for ? Date.now() + options.for : options.until,
  }));

program.command("init")
  .description("Create driftlock.config.json from the default config template")
  .option("-f, --force", "overwrite existing driftlock.config.json")
  .action(runInitCommand);

program.parseAsync().catch(error => {
  console.error(`Driftlock: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
