import { proposal, clean, changed, approved } from "./contracts";
import { jest } from "@jest/globals";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { git } from "../src/core/git/git-cli";
import * as gitManager from "../src/core/git/git-manager";
import { runReviewCommand, readReviewedPlan } from "../src/cli/commands/review";
import { runAuditCommand } from "../src/cli/commands/audit";
import { startThread } from "../src/core/utils/codex-turn";
import { readCodexRemaining } from "../src/core/utils/codex-limits";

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

function simulateCodex(plans: (typeof plan)[]) {
  const output = jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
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
      if (turn.outputSchema.title === "Auditor Plan") {
        current = plans[planningPrompts.length] ?? noop;
        planningPrompts.push(prompt);
        response = current;
      }
      if (options.sandboxMode === "workspace-write") {
        const file = current.plan[0].filesInvolved[0];
        await fs.writeFile(file, file === "app.ts" ? "run();\n" : "export const retries = 3;\n");
        response = changed(file);
      }
      return {
        events: (async function* () {
          yield { type: "turn.started" };
          yield { type: "item.completed", item: { type: "agent_message", text: JSON.stringify(response) } };
          yield { type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 3, output_tokens: 2 } };
        })(),
      };
    },
  } as unknown as Awaited<ReturnType<typeof startThread>>));
  return { output, prompts, planningPrompts, modes };
}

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
  const output = jest.spyOn(console, "log").mockImplementation(() => {});
  await runReviewCommand("quality", { format: "json", jobs: 2, maxTurns: 1, since: "HEAD" });
  const data = JSON.parse(output.mock.calls[0][0] as string);
  expect(data.results[0].status).toBe("noop");
  await fs.writeFile(report, JSON.stringify({ ...data, clean: false }));
  await expect(runAuditCommand("quality", { report })).rejects.toThrow(/dirty/);
  const high = { ...plan, plan: [{ ...plan.plan[0], risk: "HIGH" }] };
  await fs.writeFile(report, JSON.stringify({ ...data, base: null, results: [
    { auditor: "quality", status: "planned", plan: high },
  ] }));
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
