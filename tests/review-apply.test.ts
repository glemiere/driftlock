import { proposal, clean, changed, approved } from "./contracts";
import { jest } from "@jest/globals";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { git } from "../src/core/git/git-cli";
import * as gitManager from "../src/core/git/git-manager";
import { runReviewCommand, readReviewedPlan } from "../src/cli/commands/review";
import { runAuditCommand } from "../src/cli/commands/audit";
import { runRefactorCommand } from "../src/cli/commands/refactor";
import { startThread } from "../src/core/utils/codex-turn";
import { readCodexRemaining } from "../src/core/utils/codex-limits";
import { runBacklogCommand, runHealthCommand } from "../src/cli/commands/maintenance";

jest.setTimeout(90000);
jest.mock("../src/core/utils/codex-limits", () => ({
  readCodexRemaining: jest.fn(), readModels: async () => [], closeAccount: jest.fn(),
}));
jest.mock("../src/core/utils/codex-turn", () => ({
  ...jest.requireActual<typeof import("../src/core/utils/codex-turn")>("../src/core/utils/codex-turn"),
  startThread: jest.fn(),
}));

const original = process.cwd();
let dir: string;
let cwd: string;
let report: string;
const callGit = (...args: string[]) => git(cwd, args);

beforeEach(async () => {
  jest.mocked(startThread).mockReset();
  jest.mocked(readCodexRemaining).mockReset().mockResolvedValue(100);
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "driftlock-apply-"));
  cwd = path.join(dir, "repo");
  report = path.join(dir, "review.json");
  await fs.mkdir(cwd);
  await callGit("init", "-b", "main");
  for (const [key, value] of Object.entries({
    "user.name": "Fixture", "user.email": "test@example.invalid",
    "commit.gpgsign": "false", "core.hooksPath": ".git/no-hooks",
  })) await callGit("config", key, value);
  await fs.writeFile(path.join(cwd, "app.ts"), "// @ts-ignore\nrun();\n");
  await fs.writeFile(path.join(cwd, "config.ts"), "export const retries: any = 3;\n");
  await fs.writeFile(path.join(cwd, "driftlock.config.json"), JSON.stringify({
    qualityGate: {
      build: { enabled: false }, lint: { enabled: false },
      test: { run: "node -e \"process.exit(0)\"" },
    },
  }));
  await callGit("add", ".");
  await callGit("commit", "-m", "initial");
  process.chdir(cwd);
  process.exitCode = undefined;
});

afterEach(async () => {
  process.chdir(original);
  process.exitCode = undefined;
  jest.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

const plan = proposal("app.ts", "Remove suppression");
const secondPlan = proposal("config.ts", "Infer the retry count type");

function simulateCodex(plans: (typeof plan)[], execute?: (step: number) => Promise<ReturnType<typeof changed>>, campaign?: unknown) {
  let writes = 0;
  const output = jest.spyOn(console, "log").mockImplementation(() => { });
  jest.spyOn(console, "error").mockImplementation(() => { });
  const prompts: string[] = [];
  const planningPrompts: string[] = [];
  const modes: string[] = [];
  const noop = clean("app.ts");
  let current: typeof plan = noop;
  jest.mocked(startThread).mockImplementation(async options => ({
    runStreamed: async (prompt: string, turn: { outputSchema: { title: string } }) => {
      prompts.push(prompt);
      modes.push(options.sandboxMode!);
      let response: unknown = approved;
      if (turn.outputSchema.title === "Refactoring campaign") response = campaign;
      if (turn.outputSchema.title === "Auditor Plan") {
        current = plans[planningPrompts.length] ?? noop;
        planningPrompts.push(prompt);
        response = current;
      }
      if (options.sandboxMode === "workspace-write" && execute) {
        response = await execute(++writes);
      } else if (options.sandboxMode === "workspace-write") {
        const file = current.plan[0].filesInvolved[0];
        await fs.writeFile(file, file === "app.ts" ? "run();\n" : "export const retries = 3;\n");
        response = changed(file);
      }
      return {
        events: (async function*() {
          yield { type: "turn.started" };
          yield { type: "item.completed", item: { type: "agent_message", text: JSON.stringify(response) } };
          yield { type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 3, output_tokens: 2 } };
        })(),
      };
    },
  } as unknown as Awaited<ReturnType<typeof startThread>>));
  return { output, prompts, planningPrompts, modes };
}

describe("coordinated refactoring", () => {
  const campaign = {
    goal: "Remove type escapes", canonical: "config.ts",
    inventory: [{ path: "app.ts", observation: "The call has a broad suppression" }],
    milestones: [
      { auditor: "verification", objective: "Remove suppression", files: ["app.ts"], acceptance: ["check:test"] },
      { auditor: "complexity", objective: "Infer retries", files: ["config.ts"], acceptance: ["check:test"] },
    ],
  };
  const stage = (item: typeof plan) => {
    const result = structuredClone(item);
    result.plan[0].acceptance.push("check:test");
    return result;
  };
  it("designs and independently reviews inventory read-only without checking out a branch", async () => {
    const { modes, output } = simulateCodex([], undefined, campaign);
    await runRefactorCommand(undefined, { goal: campaign.goal, planOnly: true, maxTurns: 2 });
    expect(modes).toEqual(["read-only", "read-only"]);
    expect(JSON.parse(String(output.mock.calls[0][0]))).toEqual(campaign);
    expect(await callGit("branch", "--list")).toBe("* main\n");
    await expect(fs.stat(".git/driftlock")).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("rejects an invalid campaign before creating a branch or paying for a turn", async () => {
    await fs.writeFile(report, JSON.stringify(campaign));
    await expect(runRefactorCommand(report, { path: ["app.ts"] })).rejects.toThrow(/outside/);
    const unsafe = structuredClone(campaign);
    unsafe.milestones[0].acceptance = ["check:other"];
    await fs.writeFile(report, JSON.stringify(unsafe));
    await expect(runRefactorCommand(report, {})).rejects.toThrow(/disabled campaign check/);
    unsafe.milestones[0].acceptance = ["resolve:unknown-id"];
    await fs.writeFile(report, JSON.stringify(unsafe));
    await expect(runRefactorCommand(report, { planOnly: true })).rejects.toThrow(/campaign finding/);
    expect(startThread).not.toHaveBeenCalled();
    expect(await callGit("branch", "--list")).toBe("* main\n");
  });
  it("resumes the next milestone on the verified branch and restores the original checkout", async () => {
    await fs.writeFile(report, JSON.stringify(campaign));
    const { planningPrompts, output } = simulateCodex([stage(plan), stage(secondPlan)]);
    await runRefactorCommand(report, { maxCommits: 1, maxTurns: 5, maxRisk: "low" });
    expect(process.exitCode).toBeUndefined();
    const branch = (await callGit("branch", "--list", "driftlock/*")).trim();
    expect(await callGit("rev-list", "--count", "main.." + branch)).toBe("1\n");
    expect(output.mock.calls.flat().join(" ")).toContain("--resume " + branch);
    expect(await callGit("branch", "--show-current")).toBe("main\n");
    await runRefactorCommand(undefined, { resume: branch, maxTurns: 5, maxRisk: "high" });
    expect(process.exitCode).toBeUndefined();
    expect(planningPrompts).toHaveLength(2);
    expect(planningPrompts[1]).toContain('"completed":["Remove suppression"]');
    expect(planningPrompts[1]).toContain('"maximumChangeRisk":"low"');
    expect(await callGit("rev-list", "--count", "main.." + branch)).toBe("2\n");
    expect(await callGit("show", branch + ":config.ts")).toBe("export const retries = 3;\n");
    expect(await callGit("show", branch + ":app.ts")).toBe("run();\n");
    expect(await callGit("branch", "--show-current")).toBe("main\n");
    await expect(runRefactorCommand(undefined, { resume: branch })).rejects.toThrow(/complete/);
  });
  it("cannot switch milestone files or skip a blocked stage", async () => {
    await fs.writeFile(report, JSON.stringify(campaign));
    const { modes } = simulateCodex([stage(secondPlan), clean("app.ts")]);
    await runRefactorCommand(report, { maxTurns: 4 });
    expect(process.exitCode).toBe(1);
    expect(modes.every(mode => mode === "read-only")).toBe(true);
    const branch = (await callGit("branch", "--list", "driftlock/*")).trim();
    expect(await callGit("rev-parse", branch)).toEqual(await callGit("rev-parse", "main"));
  });
  it("refuses a moved branch before any further model turn, even in plan-only mode", async () => {
    await fs.writeFile(report, JSON.stringify(campaign));
    const { modes } = simulateCodex([stage(plan)]);
    await runRefactorCommand(report, { maxCommits: 1, maxTurns: 5 });
    const branch = (await callGit("branch", "--list", "driftlock/*")).trim();
    await callGit("switch", branch);
    await callGit("commit", "--allow-empty", "-m", "unexpected extra commit");
    await callGit("switch", "main");
    await expect(runRefactorCommand(undefined, { resume: branch, planOnly: true })).rejects.toThrow(/branch moved/);
    expect(modes).toHaveLength(5);
    expect(await callGit("branch", "--show-current")).toBe("main\n");
  });
  it("stops when the designer cannot justify a safe migration", async () => {
    const { modes } = simulateCodex([], undefined, { ...campaign, milestones: [] });
    await expect(runRefactorCommand(undefined, { goal: campaign.goal, planOnly: true })).rejects.toThrow(/No safe/);
    expect(modes).toEqual(["read-only"]);
    expect(await callGit("branch", "--list")).toBe("* main\n");
  });
});

it("targets a backlog ID with the right specialist and accounts only for the verified branch", async () => {
  const cleanup = proposal("app.ts", "Remove suppression");
  const { output, planningPrompts, prompts } = simulateCodex([cleanup]);
  await runBacklogCommand({ status: "open", limit: 5, format: "json" });
  const issue = JSON.parse(String(output.mock.calls[0][0])).issues[0];
  cleanup.plan[0].acceptance.push("resolve:" + issue.id);
  await runAuditCommand(undefined, { workflow: "clean", issue: issue.id, maxTurns: 5 });
  expect(process.exitCode).toBeUndefined();
  expect(planningPrompts[0]).toContain('name="verification"');
  expect(planningPrompts[0]).toContain('"maximumChangeRisk":"low"');
  expect(prompts[1]).toContain("requested_findings");
  expect(prompts[1]).toContain(issue.id);
  expect(planningPrompts).toHaveLength(1);
  expect(output.mock.calls.flat().join(" ")).toContain("Verified resolve:" + issue.id);
  const branch = (await callGit("branch", "--list", "driftlock/*")).trim();
  await callGit("switch", branch);
  output.mockClear();
  await runHealthCommand({ format: "json" });
  expect(JSON.parse(String(output.mock.calls[0][0])).impact).toMatchObject({ runs: 1, commits: 1, retained: 1, calls: 5, tokens: 60 });
  await expect(runAuditCommand(undefined, { workflow: "clean", issue: issue.id })).rejects.toThrow(/Unknown/);
});

it("retains the clean workflow when applying a saved review and keeps it local by default", async () => {
  const config = JSON.parse(await fs.readFile("driftlock.config.json", "utf8"));
  config.pullRequest = { enabled: true };
  await fs.writeFile("driftlock.config.json", JSON.stringify(config));
  await callGit("commit", "-am", "Enable publication for ordinary audits");
  const push = jest.spyOn(gitManager, "pushBranch").mockResolvedValue(false);
  const cleanup = proposal("app.ts", "Restore the type check");
  const { output, modes } = simulateCodex([cleanup]);
  await runBacklogCommand({ status: "open", limit: 5, format: "json" });
  const issue = JSON.parse(String(output.mock.calls[0][0])).issues[0].id;
  cleanup.plan[0].acceptance.push("resolve:" + issue);
  output.mockClear();
  await runReviewCommand(undefined, { workflow: "clean", issue, format: "json", jobs: 1, maxTurns: 2 });
  const data = JSON.parse(String(output.mock.calls[0][0]));
  expect(data).toMatchObject({ clean: true, workflow: "clean", issue, results: [{ auditor: "verification", status: "planned" }] });
  await fs.writeFile(report, JSON.stringify({ ...data, issue: "other-id" }));
  await expect(runAuditCommand("verification", { report, maxTurns: 4 })).rejects.toThrow(/selected issue/);
  expect(modes).toHaveLength(2);
  expect(await callGit("branch", "--list")).toBe("* main\n");
  await fs.writeFile(report, JSON.stringify(data));
  await runAuditCommand("verification", { report, maxTurns: 4 });
  expect(process.exitCode).toBeUndefined();
  expect(modes).toHaveLength(6);
  expect(push).not.toHaveBeenCalled();
  expect(await callGit("branch", "--show-current")).toBe("main\n");
});

it("remembers a failed objective only while the supporting evidence is unchanged", async () => {
  const attempt = proposal("app.ts", "Fix the call");
  const { output } = simulateCodex([attempt], async () => {
    await fs.appendFile("app.ts", "// unrelated edit\n");
    return changed("app.ts");
  });
  const issue = async () => {
    output.mockClear();
    await runBacklogCommand({ status: "open", limit: 5, format: "json" });
    return JSON.parse(String(output.mock.calls[0][0])).issues[0];
  };
  const { id } = await issue();
  attempt.plan[0].acceptance.push("resolve:" + id);
  await runAuditCommand(undefined, { workflow: "clean", issue: id, maxTurns: 5 });
  expect(process.exitCode).toBe(1);
  expect(await callGit("status", "--porcelain")).toBe("");
  expect(await issue()).toMatchObject({ id, status: "open", rejectedRuns: 1 });
  await fs.appendFile("app.ts", "// changed since review\n");
  expect(await issue()).toMatchObject({ id, status: "open", rejectedRuns: 0 });
});

describe("test-first hardening", () => {
  const initial = 'const assert = require("node:assert/strict");\nconst clamp = require("./clamp");\nassert.equal(clamp(2), 2);\n';
  const failing = initial + "assert.equal(clamp(0), 0);\n";
  async function harden(test: string, weaken = false) {
    const config = JSON.parse(await fs.readFile("driftlock.config.json", "utf8"));
    config.qualityGate.test.run = "node clamp.test.js";
    config.reviewMode = "compact";
    await fs.writeFile("driftlock.config.json", JSON.stringify(config));
    await fs.writeFile("clamp.test.js", initial);
    await fs.writeFile("clamp.js", "module.exports = n => Math.max(n, 1);\n");
    await callGit("add", ".");
    await callGit("commit", "-m", "regression");
    const fix = proposal("clamp.js", "Preserve zero");
    fix.plan[0].filesInvolved.push("clamp.test.js");
    fix.plan[0].steps = ["Add an assertion for zero", "Correct the lower bound"];
    fix.plan[0].acceptance = ["check:test", "reproduce:clamp.test.js", "A zero remains zero"];
    const simulated = simulateCodex([fix], async step => {
      if (step === 1) {
        await fs.writeFile("clamp.test.js", test);
        return changed("clamp.test.js");
      }
      if (weaken) {
        await fs.writeFile("clamp.test.js", initial);
        return changed("clamp.test.js");
      }
      await fs.writeFile("clamp.js", "module.exports = n => Math.max(n, 0);\n");
      return changed("clamp.js");
    });
    await runAuditCommand("quality", { workflow: "harden", maxTurns: 8 });
    const branch = (await callGit("branch", "--list", "driftlock/*")).trim();
    expect(await callGit("branch", "--show-current")).toBe("main\n");
    expect(await callGit("status", "--porcelain")).toBe("");
    return { ...simulated, branch };
  }
  it("observes the failed assertion on unchanged code and preserves it through both full reviews", async () => {
    const { modes, prompts, branch } = await harden(failing);
    expect(process.exitCode).toBeUndefined();
    expect(modes).toEqual(["read-only", "read-only", "workspace-write", "read-only", "read-only", "workspace-write", "read-only", "read-only"]);
    expect(prompts[3]).toContain("AssertionError");
    expect(prompts[5]).toContain("reproduced_failure");
    expect(await callGit("show", branch + ":clamp.test.js")).toBe(failing);
    expect(await callGit("show", branch + ":clamp.js")).toContain("Math.max(n, 0)");
  });
  it.each([
    ["a passing test", initial + "assert.equal(clamp(3),3);\n", false],
    ["syntax errors", initial + "invalid) expected\n", false],
    ["a compiler diagnostic that quotes an assertion", initial + "console.error('error[E0425]: expected: zero'); process.exit(1);\n", false],
    ["an undefined input in an assertion", initial + "assert.equal(clamp(missing), 0);\n", false],
    ["an exception with an assertion-like test name", initial + "console.log('should be zero'); null.value;\n", false],
    ["undoing the test", failing, true],
  ] as const)("refuses %s and rolls back", async (_, test, weaken) => {
    const { branch, modes } = await harden(test, weaken);
    expect(process.exitCode).toBe(1);
    if (!weaken) expect(modes).toHaveLength(3);
    expect(await callGit("rev-parse", branch)).toEqual(await callGit("rev-parse", "main"));
    expect(await fs.readFile("clamp.test.js", "utf8")).toBe(initial);
  });
});

it("reviews read-only, applies that exact plan on a new local branch and refuses stale reports", async () => {
  const { output, prompts, modes } = simulateCodex([plan]);
  await runReviewCommand("quality", { format: "json", jobs: 1, maxTurns: 2, path: ["app.ts"] });
  const json = output.mock.calls[0][0] as string;
  const data = JSON.parse(json);
  expect(data.version).toBe(2);
  await fs.writeFile(report, JSON.stringify({ ...data, version: 1 }));
  await expect(readReviewedPlan(report, "quality", [])).rejects.toThrow(/version 2/);
  expect(data).toMatchObject({ clean: true, usage: { turns: 2, inputTokens: 20 }, results: [{ plan }] });
  expect(prompts[0]).toContain("suppression");
  expect(modes).toEqual(["read-only", "read-only"]);
  expect(await callGit("branch", "--list")).toBe("* main\n");
  await fs.writeFile(report, json);
  await runAuditCommand("quality", { report, maxTurns: 4 });
  expect(process.exitCode).toBeUndefined();
  expect(modes.slice(2)).toEqual(["read-only", "workspace-write", "read-only", "read-only"]);
  expect(await callGit("branch", "--show-current")).toBe("main\n");
  expect(await callGit("status", "--porcelain")).toBe("");
  expect(await fs.readFile("app.ts", "utf8")).toContain("@ts-ignore");
  const branch = (await callGit("branch", "--list", "driftlock/*")).trim();
  expect(await callGit("show", branch + ":app.ts")).toBe("run();\n");
  await callGit("switch", branch);
  await expect(readReviewedPlan(report, "quality", [])).rejects.toThrow(/stale/i);
});

it("spends no turns on an empty diff and will not apply a dirty or high-risk report", async () => {
  const output = jest.spyOn(console, "log").mockImplementation(() => { });
  await runReviewCommand("quality", { format: "json", jobs: 2, maxTurns: 1, since: "HEAD" });
  const data = JSON.parse(output.mock.calls[0][0] as string);
  expect(data.results[0].status).toBe("noop");
  await fs.writeFile(report, JSON.stringify({ ...data, clean: false }));
  await expect(runAuditCommand("quality", { report })).rejects.toThrow(/dirty/);
  const high = { ...plan, plan: [{ ...plan.plan[0], risk: "HIGH" }] };
  await fs.writeFile(report, JSON.stringify({
    ...data, base: null, results: [
      { auditor: "quality", status: "planned", plan: high },
    ]
  }));
  await expect(runAuditCommand("quality", { report })).rejects.toThrow(/risk limit/);
  expect(startThread).not.toHaveBeenCalled();
  expect(await callGit("branch", "--list")).toBe("* main\n");
});

describe("persist", () => {
  const options = { persist: true, maxTurns: 60, maxCommits: 2, pr: false };

  async function restoredCheckout() {
    expect(await callGit("branch", "--show-current")).toBe("main\n");
    expect(await callGit("status", "--porcelain")).toBe("");
    expect(await fs.readFile("app.ts", "utf8")).toContain("@ts-ignore");
    expect(await fs.readFile("config.ts", "utf8")).toContain(": any");
  }

  it("runs only the requested auditor across passes and stops at two separate local commits", async () => {
    const config = JSON.parse(await fs.readFile("driftlock.config.json", "utf8"));
    config.pullRequest = { enabled: true };
    await fs.writeFile("driftlock.config.json", JSON.stringify(config));
    await callGit("commit", "-am", "Enable PRs for ordinary audits");
    const push = jest.spyOn(gitManager, "pushBranch").mockResolvedValue(false);
    const { planningPrompts } = simulateCodex([plan, secondPlan]);
    await runAuditCommand("quality", { ...options, pr: undefined });
    expect(push).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
    expect(planningPrompts).toEqual([
      expect.stringContaining('kind="auditor" name="quality"'),
      expect.stringContaining('kind="auditor" name="quality"'),
    ]);
    expect(planningPrompts[1]).toContain(plan.plan[0].action);
    await restoredCheckout();
    const branch = (await callGit("branch", "--list", "driftlock/*")).trim();
    expect(await callGit("rev-list", "--count", `main..${branch}`)).toBe("2\n");
    expect(await callGit("show", `${branch}^:app.ts`)).toBe("run();\n");
    expect(await callGit("show", `${branch}^:config.ts`)).toContain(": any");
    expect(await callGit("show", `${branch}:config.ts`)).toBe("export const retries = 3;\n");
    const digest = await fs.readFile(path.join(".git", "driftlock", "runs", path.basename(branch) + ".txt"), "utf8");
    expect(digest).toContain("Commit limit reached");
    expect(digest).toContain("2 commits");
    expect(digest).toContain(`git diff ${(await callGit("rev-parse", "main")).trim()}..${branch}`);
  });

  it("skips validation and execution of a previously committed proposal", async () => {
    const { planningPrompts, modes } = simulateCodex([plan, plan]);
    await runAuditCommand("quality", options);
    expect(process.exitCode).toBeUndefined();
    expect(planningPrompts).toHaveLength(2);
    expect(modes).toEqual(["read-only", "read-only", "workspace-write", "read-only", "read-only", "read-only"]);
    await restoredCheckout();
    const branch = (await callGit("branch", "--list", "driftlock/*")).trim();
    expect(await callGit("rev-list", "--count", `main..${branch}`)).toBe("1\n");
  });

  it("stops after a complete pass with no useful work", async () => {
    const { planningPrompts, modes } = simulateCodex([]);
    await runAuditCommand("quality,complexity", options);
    expect(process.exitCode).toBeUndefined();
    expect(planningPrompts).toEqual([
      expect.stringContaining('kind="auditor" name="quality"'),
      expect.stringContaining('kind="auditor" name="complexity"'),
    ]);
    expect(modes).toEqual(["read-only", "read-only"]);
    await restoredCheckout();
  });

  it("defers the whole plan before opening a writer when verification cannot fit", async () => {
    const { modes } = simulateCodex([plan]);
    await runAuditCommand("quality", { ...options, maxTurns: 3 });
    expect(process.exitCode).toBeUndefined();
    expect(modes).toEqual(["read-only", "read-only"]);
    await restoredCheckout();
    expect(await callGit("rev-list", "--count", "--all", "^main")).toBe("0\n");
  });

  it("respects the Codex reserve before creating a branch or spending a turn", async () => {
    const { output } = simulateCodex([plan]);
    jest.mocked(readCodexRemaining).mockResolvedValue(20);
    await runAuditCommand("quality", { ...options, reserve: 20 });
    expect(process.exitCode).toBeUndefined();
    expect(output.mock.calls.flat().join("\n")).toContain("Codex reserve reached");
    expect(startThread).not.toHaveBeenCalled();
    expect(await callGit("branch", "--list")).toBe("* main\n");
  });

  it("distinguishes a new reserve denial immediately before the writer from a failed last call", async () => {
    const { modes, output } = simulateCodex([plan]);
    jest.mocked(readCodexRemaining)
      .mockResolvedValueOnce(80).mockResolvedValueOnce(60).mockResolvedValueOnce(35).mockResolvedValueOnce(20);
    await runAuditCommand("quality", { ...options, reserve: 20 });
    expect(modes).toEqual(["read-only", "read-only"]);
    expect(process.exitCode).toBeUndefined();
    expect(output.mock.calls.flat().join("\n")).toContain("Codex reserve reached");
    await restoredCheckout();
  });
});

it("verifies a clean deletion-only review using the pinned base blob", async () => {
  await callGit("rm", "app.ts");
  await callGit("commit", "-qm", "Remove the retired module");
  const { output, prompts } = simulateCodex([clean("app.ts")]);
  await runReviewCommand("quality", { format: "json", jobs: 1, maxTurns: 2, since: "HEAD~1" });
  expect(process.exitCode).toBeUndefined();
  expect(prompts[0]).toContain('"deletedEvidenceOnly":["app.ts"]');
  expect(JSON.parse(output.mock.calls[0][0] as string).results).toMatchObject([{ status: "noop" }]);
});

it("continues read-only review through every high-priority batch before reporting clean", async () => {
  const files = Array.from({ length: 24 }, (_, i) => "conflict-" + String(i).padStart(2, "0") + ".yaml");
  for (const file of files) await fs.writeFile(file, "<<<<<<< example\na\n=======\nb\n>>>>>>> example\n");
  const batch = (names: string[]) => ({ ...clean(names[0]), inspected: names });
  const { output, planningPrompts } = simulateCodex([batch(files.slice(0, 20)), batch(files.slice(20))]);
  await runReviewCommand("quality", { format: "json", jobs: 1, maxTurns: 4, since: "HEAD" });
  expect(planningPrompts).toHaveLength(2);
  const report = JSON.parse(String(output.mock.calls[0][0]));
  expect(report.results[0]).toMatchObject({ status: "noop", inspected: files });
  expect(report.usage.turns).toBe(4);
});
