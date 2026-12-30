#!/usr/bin/env node

import { Command, InvalidArgumentError, Option } from "commander";
import { runAuditCommand } from "./commands/audit";
import { runInitCommand } from "./commands/init";
import { runReviewCommand } from "./commands/review";
import { runScanCommand } from "./commands/scan";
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
  driftlock scan --since HEAD
  driftlock scan --since origin/main --fail-on medium --format json
  driftlock review complexity,quality --path src --format json > /tmp/review.json
  driftlock apply /tmp/review.json complexity
  driftlock persist security,reliability --for 4h --reserve 20%
  driftlock audit consistency --max-commits 1 --no-pr`);

const scope = (command: Command) => command
  .option("--since <ref>", "compare with a Git commit and focus on changed files")
  .option("--path <path>", "limit scope to a file or directory (repeatable)", (value: string, all: string[] = []) => [...all, value]);
const auditors = (command: Command) => command
  .argument("[auditors]", "comma-separated auditor names (default: all enabled)");
const turns = (command: Command) => command
  .option("--max-turns <n>", "total Codex calls including validators and retries", count(10000), 60);
const execution = (command: Command) => turns(command)
  .addOption(new Option("--max-risk <risk>", "highest allowed plan risk").choices(["low", "medium", "high"]).default("medium"))
  .option("--pr", "push and open a GitHub PR on success")
  .option("--no-pr", "keep commits local even if PRs are configured")
  .option("--debug", "write audit logs to a private temporary directory");

scope(program.command("scan").description("Scan local source and Git history offline"))
  .addOption(new Option("--format <type>", "report format").choices(["text", "json", "sarif", "html"]).default("text"))
  .addOption(new Option("--fail-on <level>", "exit 2 on findings at or above this severity").choices(["low", "medium", "high"]))
  .option("--limit <n>", "maximum findings in text output", count(50000), 15)
  .action(runScanCommand);

turns(scope(auditors(program.command("review").description("Propose and validate plans in read-only Codex threads"))))
  .option("--jobs <n>", "parallel reviewers", count(8), 2)
  .addOption(new Option("--format <type>", "report format").choices(["text", "json"]).default("text"))
  .action(runReviewCommand);

execution(program.command("apply").description("Revalidate and execute one plan from a clean review"))
  .argument("<report>", "JSON from driftlock review --format json")
  .argument("<auditor>", "one auditor from the report")
  .action((report, auditor, options) => runAuditCommand(auditor, { ...options, report }));

const fixes = (command: Command) => execution(scope(auditors(command)))
  .option("--max-commits <n>", "stop after this many commits", count(10000));

fixes(program.command("audit").description("Plan and apply fixes on a fresh Git branch"))
  .option("--rounds <n>", "maximum passes over selected auditors", count(100), 1)
  .action(runAuditCommand);

fixes(program.command("persist").description("Keep fixing issues until a full pass makes no changes or a limit is reached"))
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
