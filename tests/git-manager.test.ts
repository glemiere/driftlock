import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import * as gitCli from "../src/core/git/git-cli";
import {
  assertChangesInScope,
  assertCleanWorkingTree,
  commitPlanChanges,
  ensureDriftlockBranch,
  openPullRequest,
  pushBranch,
  restoreBranch,
} from "../src/core/git/git-manager";
import { captureWorktreeSnapshot, diffWorktreeSnapshots } from "../src/core/git/worktree";
import { rollbackWorkingTree } from "../src/core/git/rollback";

jest.mock("../src/cli/tui", () => ({ tui: { logLeft: jest.fn() } }));

jest.setTimeout(30000);

describe("pull request publication", () => {
  afterEach(() => { jest.restoreAllMocks(); });

  it("pins the push to the verified commit and refuses a branch that moved", async () => {
    const ctx = { branch: "driftlock/fix", expectedHead: "a".repeat(40) };
    const git = jest.spyOn(gitCli, "git").mockResolvedValueOnce("b".repeat(40)).mockResolvedValue("");
    expect(await pushBranch(ctx, "/repo")).toBe(false);
    expect(git).toHaveBeenCalledTimes(1);
    git.mockResolvedValueOnce(ctx.expectedHead + "\n");
    expect(await pushBranch(ctx, "/repo")).toBe(true);
    expect(git).toHaveBeenLastCalledWith("/repo", ["push", "origin", ctx.expectedHead + ":refs/heads/driftlock/fix"]);
  });

  it("passes the base and summary as literal arguments to gh", async () => {
    const gh = jest.spyOn(gitCli, "runGitTool").mockResolvedValueOnce("").mockResolvedValue("url");
    const ctx = { branch: "driftlock/test", originalBranch: "main';$ref" };
    await openPullRequest(ctx, "/repo", { title: "don't expand $(echo test)", body: "details" });
    expect(gh).toHaveBeenLastCalledWith("gh", "/repo", [
      "pr", "create", "--head", ctx.branch, "--base", ctx.originalBranch,
      "--title", "don't expand $(echo test)", "--body-file", expect.any(String),
    ]);
  });

  it("reports failure if no PR was created", async () => {
    jest.spyOn(gitCli, "runGitTool").mockRejectedValue(new Error("not authenticated"));
    await expect(openPullRequest({ branch: "driftlock/test" }, "/repo")).rejects.toThrow(/not authenticated/);
  });
});

describe("Git management in a temporary repository", () => {
  let cwd: string;
  const run = (...args: string[]) => gitCli.git(cwd, args);
  const write = (file: string, text: string) => fs.writeFile(path.join(cwd, file), text);

  beforeEach(async () => {
    cwd = await fs.mkdtemp(path.join(os.tmpdir(), "driftlock-git-"));
    await run("init", "-b", "main");
    await run("config", "user.email", "test@example.invalid");
    await run("config", "user.name", "Test");
    await run("config", "commit.gpgsign", "false");
    await run("config", "core.hooksPath", ".git/test-hooks");
    await write("tracked", "initial\n");
    await run("add", "tracked");
    await run("commit", "-m", "initial");
  });

  afterEach(async () => {
    await fs.rm(cwd, { recursive: true, force: true });
  });

  it("commits literal text to a fresh branch, handles no change, and restores the original branch", async () => {
    const original = "wip/feature';$value";
    await run("branch", "-m", original);
    const ctx = await ensureDriftlockBranch(cwd);
    expect(ctx.originalBranch).toEqual(original);
    expect(ctx.branch).toMatch(/^driftlock\//);
    const scope = { allowedPaths: ["./tracked"], gitContext: ctx };
    await expect(commitPlanChanges("empty", cwd, scope)).resolves.toBe(false);
    await write("tracked", "first\n");
    const title = "don't expand $HOME or $(echo test)";
    await expect(commitPlanChanges(title, cwd, scope)).resolves.toBe(true);
    expect(await run("log", "-1", "--format=%s")).toEqual(title + "\n");
    expect(ctx.expectedHead).toEqual((await run("rev-parse", "HEAD")).trim());
    await write("tracked", "second\n");
    await expect(commitPlanChanges("second", cwd, scope)).resolves.toBe(true);
    await restoreBranch(ctx, cwd);
    expect(await run("branch", "--show-current")).toEqual(original + "\n");
    expect(await run("rev-parse", "HEAD")).toEqual(ctx.originalHead + "\n");
  });

  it("detects a reversal by tree contents even if its description is different", async () => {
    const scope = { allowedPaths: ["tracked"], seenTrees: new Set<string>() };
    await write("tracked", "fixed\n");
    await expect(commitPlanChanges("fix", cwd, scope)).resolves.toBe(true);
    await write("tracked", "initial\n");
    await expect(commitPlanChanges("another idea", cwd, scope)).resolves.toBe("repeated");
    await rollbackWorkingTree(cwd, scope);
    expect(await fs.readFile(path.join(cwd, "tracked"), "utf8")).toBe("fixed\n");
    expect(await run("rev-list", "--count", "HEAD")).toBe("2\n");
  });

  it("will not commit a different staged tree even when every path is approved", async () => {
    const approvedTree = (await run("rev-parse", "HEAD^{tree}")).trim();
    await write("tracked", "late mutation\n");
    await expect(commitPlanChanges("unsafe", cwd, { allowedPaths: ["tracked"], approvedTree }))
      .rejects.toThrow(/staged Git tree differs/);
    expect(await run("rev-list", "--count", "HEAD")).toBe("1\n");
  });

  it("restores the original commit when starting in detached HEAD", async () => {
    await run("switch", "--detach", "HEAD");
    const ctx = await ensureDriftlockBranch(cwd);
    expect(ctx.originalBranch).toBeUndefined();
    await write("tracked", "new\n");
    await commitPlanChanges("change", cwd, { gitContext: ctx });
    await restoreBranch(ctx, cwd);
    expect(await run("branch", "--show-current")).toEqual("");
    expect(await run("rev-parse", "HEAD")).toEqual(ctx.originalHead + "\n");
  });

  it("stops when no Driftlock branch can be created", async () => {
    await run("branch", "driftlock");
    await expect(ensureDriftlockBranch(cwd)).rejects.toThrow(/switch failed/);
    expect(await run("branch", "--show-current")).toBe("main\n");
  });

  it("refuses to operate on an unexpected checkout or an unapproved commit", async () => {
    const ctx = await ensureDriftlockBranch(cwd);
    await run("switch", "main");
    await expect(assertCleanWorkingTree(cwd, ctx)).rejects.toThrow(/Checkout changed/);
    await expect(commitPlanChanges("wrong", cwd, { gitContext: ctx })).rejects.toThrow(/Checkout changed/);
    await expect(restoreBranch(ctx, cwd)).rejects.toThrow(/Checkout changed/);
    await run("switch", ctx.branch!);
    await run("commit", "--allow-empty", "-m", "unapproved");
    await expect(assertChangesInScope(cwd, { gitContext: ctx })).rejects.toThrow(/HEAD changed/);
  });

  it("does not carry uncommitted changes back to the original branch on commit failure", async () => {
    const ctx = await ensureDriftlockBranch(cwd);
    await run("config", "commit.gpgsign", "true");
    await run("config", "gpg.format", "openpgp");
    await run("config", "gpg.program", path.join(cwd, "missing-signer"));
    await write("tracked", "new\n");
    await expect(commitPlanChanges("failed", cwd, { gitContext: ctx })).rejects.toThrow(/commit failed/);
    await expect(restoreBranch(ctx, cwd)).rejects.toThrow(/not clean/);
    expect(await run("branch", "--show-current")).toBe(ctx.branch + "\n");
  });

  it("checks both sides of staged renames and rejects excluded files even when listed", async () => {
    await run("mv", "tracked", "next");
    await expect(assertChangesInScope(cwd, { allowedPaths: ["next"] })).rejects.toThrow(/tracked/);
    await expect(assertChangesInScope(cwd, { allowedPaths: ["tracked"] })).rejects.toThrow(/next/);
    await expect(assertChangesInScope(cwd, {
      allowedPaths: ["tracked", "next"], excludePaths: ["next"],
    })).rejects.toThrow(/excluded/);
    await expect(assertChangesInScope(cwd, {
      allowedPaths: ["tracked", "next"], excludePaths: ["nex"],
    })).resolves.toEqual(new Map([["tracked", "staged-deletion"], ["next", "tracked"]]));
    await expect(commitPlanChanges("move", cwd, {
      allowedPaths: ["tracked", "next"],
    })).resolves.toBe(true);
  });

  it("detects nested untracked files and rejects paths outside the plan before staging", async () => {
    await run("config", "status.showUntrackedFiles", "no");
    await fs.mkdir(path.join(cwd, "nested"));
    const unplanned = "nested/line\nbreak";
    await write(unplanned, "content\n");
    await write("tracked", "changed\n");
    await expect(assertCleanWorkingTree(cwd)).rejects.toThrow(/nested/);
    await expect(commitPlanChanges("oops", cwd, { allowedPaths: ["tracked"] })).rejects.toThrow(/nested/);
    expect(await run("diff", "--cached", "--name-only")).toBe("");
    await expect(assertChangesInScope(cwd, { excludePaths: [path.join(cwd, "nested")] })).rejects.toThrow(/excluded/);
    await expect(assertChangesInScope(cwd, { allowedPaths: [] })).rejects.toThrow(/tracked/);
    await expect(assertCleanWorkingTree(path.join(cwd, "nested"))).rejects.toThrow(/repository root/);

    const before = await captureWorktreeSnapshot(cwd);
    await write(unplanned, "changed again\n");
    const after = await captureWorktreeSnapshot(cwd);
    expect(diffWorktreeSnapshots(before!, after!)).toEqual([unplanned]);
  });

  it("rolls back staged moves and individual new files while preserving ignored siblings", async () => {
    const gitContext = await ensureDriftlockBranch(cwd);
    await run("mv", "tracked", "next");
    await write("next", "unstaged change\n");
    await fs.mkdir(path.join(cwd, "new"));
    await write(".git/info/exclude", "/new/ignored\n");
    await write("new/ignored", "keep me");
    await write("new/generated", "remove me");
    await rollbackWorkingTree(cwd, {
      allowedPaths: ["tracked", "next", "new/generated"],
      gitContext,
    });
    expect(await fs.readFile(path.join(cwd, "tracked"), "utf8")).toBe("initial\n");
    expect(await fs.readdir(path.join(cwd, "new"))).toEqual(["ignored"]);
    await assertCleanWorkingTree(cwd);
  });

  it("refuses rollback before touching anything if new work falls outside the plan", async () => {
    await write("tracked", "my change\n");
    await write("other", "concurrent change\n");
    await expect(rollbackWorkingTree(cwd, { allowedPaths: ["tracked"] })).rejects.toThrow(/other/);
    expect(await fs.readFile(path.join(cwd, "tracked"), "utf8")).toBe("my change\n");
    expect(await fs.readFile(path.join(cwd, "other"), "utf8")).toBe("concurrent change\n");
  });
});
