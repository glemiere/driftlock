import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { tui } from "../../cli/tui";
import { git, runGitTool } from "./git-cli";
import { readWorktreeChanges, type WorktreeChanges } from "./worktree";

export type GitContext = {
  originalBranch?: string;
  originalHead?: string;
  branch?: string;
  didCreateBranch?: boolean;
  expectedHead?: string;
};

export type ChangeScope = {
  allowedPaths?: readonly string[];
  excludePaths?: readonly string[];
  gitContext?: GitContext;
  seenTrees?: Set<string>;
};

function makeBranchName(): string {
  const now = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  return `driftlock/${now}-${randomUUID().slice(0, 8)}`;
}

async function currentBranch(cwd: string): Promise<string | undefined> {
  return (await git(cwd, ["branch", "--show-current"])).trim() || undefined;
}

async function currentHead(cwd: string): Promise<string> {
  return (await git(cwd, ["rev-parse", "--verify", "HEAD"])).trim();
}

async function assertExpectedCheckout(cwd: string, ctx?: GitContext): Promise<void> {
  if (!ctx?.branch) return;
  if (await currentBranch(cwd) !== ctx.branch) {
    throw new Error(`Checkout changed during audit. Expected branch ${ctx.branch}.`);
  }
  if (ctx.expectedHead && await currentHead(cwd) !== ctx.expectedHead) {
    throw new Error(`HEAD changed during audit. Expected ${ctx.expectedHead} on ${ctx.branch}.`);
  }
}

export async function ensureDriftlockBranch(cwd: string): Promise<GitContext> {
  const originalBranch = await currentBranch(cwd);
  const originalHead = await currentHead(cwd);
  const branch = makeBranchName();
  await git(cwd, ["switch", "--no-overwrite-ignore", "--create", branch, originalHead]);
  const ctx = { originalBranch, originalHead, branch, didCreateBranch: true, expectedHead: originalHead };
  await assertExpectedCheckout(cwd, ctx);
  tui.logLeft(`Switched to driftlock branch: ${branch}`, "success");
  return ctx;
}

export async function assertCleanWorkingTree(cwd: string, ctx?: GitContext): Promise<void> {
  await assertExpectedCheckout(cwd, ctx);
  const dirty = [...(await readWorktreeChanges(cwd)).keys()];
  if (dirty.length) {
    throw new Error(
      "Working tree is not clean. Commit/stash your changes (and ignore generated files) before running Driftlock.\n\n" +
      dirty.slice(0, 20).join("\n")
    );
  }
}

export async function restoreBranch(ctx: GitContext, cwd: string): Promise<void> {
  if (!ctx.didCreateBranch) return;
  await assertCleanWorkingTree(cwd, ctx);
  if (ctx.originalBranch) {
    await git(cwd, ["switch", "--no-overwrite-ignore", "--no-guess", "--", ctx.originalBranch]);
    if (await currentBranch(cwd) !== ctx.originalBranch) {
      throw new Error(`Could not restore original branch ${ctx.originalBranch}.`);
    }
  } else if (ctx.originalHead) {
    await git(cwd, ["switch", "--no-overwrite-ignore", "--detach", ctx.originalHead]);
    if (await currentBranch(cwd) || await currentHead(cwd) !== ctx.originalHead) {
      throw new Error(`Could not restore detached HEAD ${ctx.originalHead}.`);
    }
  } else {
    throw new Error("Missing original checkout. Cannot restore branch.");
  }
  tui.logLeft(`Restored checkout: ${ctx.originalBranch ?? ctx.originalHead}`, "success");
}

export function assertPathsInScope(cwd: string, files: string[], scope: ChangeScope): void {
  const allowed = scope.allowedPaths && new Set(scope.allowedPaths.map(file => path.resolve(cwd, file)));
  const excluded = (scope.excludePaths ?? []).map(file => path.resolve(cwd, file));
  const unexpected = files.filter(file => {
    const absolute = path.resolve(cwd, file);
    if (allowed && !allowed.has(absolute)) return true;
    return excluded.some(dir => absolute === dir || absolute.startsWith(dir + path.sep));
  });
  if (unexpected.length) {
    throw new Error(`Changes outside the approved plan or in excluded paths: ${unexpected.join(", ")}`);
  }
}

/** Check actual staged, unstaged and new files against the approved plan. */
export async function assertChangesInScope(cwd: string, scope: ChangeScope = {}): Promise<WorktreeChanges> {
  await assertExpectedCheckout(cwd, scope.gitContext);
  const changes = await readWorktreeChanges(cwd);
  assertPathsInScope(cwd, [...changes.keys()], scope);
  return changes;
}

/** A repeated tree is left staged for scoped rollback. Git errors throw. */
export async function commitPlanChanges(
  message: string,
  cwd: string,
  scope: ChangeScope = {}
): Promise<boolean | "repeated"> {
  const changes = await assertChangesInScope(cwd, scope);
  if (!changes.size) return false;
  // A staged deletion no longer has an index entry for git add to match.
  const files = [...changes].filter(([, kind]) => kind !== "staged-deletion").map(([file]) => file);
  if (files.length) await git(cwd, ["--literal-pathspecs", "add", "-A", "--", ...files]);
  await assertChangesInScope(cwd, scope);
  const staged = await git(cwd, ["diff", "--cached", "--name-only", "-z", "HEAD", "--"]);
  if (!staged) {
    await assertCleanWorkingTree(cwd);
    return false;
  }

  // Different auditors can propose opposite changes in different words.
  // Compare the actual staged snapshot against every previous checkpoint.
  if (scope.seenTrees) {
    scope.seenTrees.add((await git(cwd, ["rev-parse", "HEAD^{tree}"])).trim());
    const candidate = (await git(cwd, ["write-tree"])).trim();
    if (scope.seenTrees.has(candidate)) return "repeated";
  }
  await git(cwd, ["commit", "-m", message]);
  // Commit hooks can modify the index. Recheck the actual commit before
  // accepting it as a new checkpoint or allowing a push.
  const committed = await git(cwd, ["diff", "--no-renames", "--name-only", "-z", "HEAD^", "HEAD", "--"]);
  assertPathsInScope(cwd, committed.split("\0").filter(Boolean), scope);
  const ctx = scope.gitContext;
  if (ctx?.branch) {
    if (ctx.expectedHead && (await git(cwd, ["rev-parse", "HEAD^"])).trim() !== ctx.expectedHead) {
      throw new Error("Unexpected parent for the Driftlock commit. Inspect the branch before continuing.");
    }
    ctx.expectedHead = await currentHead(cwd);
  }
  await assertCleanWorkingTree(cwd, ctx);
  return true;
}

export async function pushBranch(ctx: GitContext, cwd: string): Promise<boolean> {
  if (!ctx.branch) return false;
  try {
    if (ctx.expectedHead) {
      const tip = await git(cwd, ["rev-parse", "--verify", `refs/heads/${ctx.branch}`]);
      if (tip.trim() !== ctx.expectedHead) throw new Error("The audit branch changed before push.");
    }
    await git(cwd, ["push", "-u", "origin", ctx.branch]);
    tui.logLeft(`Pushed branch ${ctx.branch} to origin.`, "success");
    return true;
  } catch (error) {
    tui.logLeft(`Failed to push branch ${ctx.branch}: ${error}`, "warn");
    return false;
  }
}

type OpenPullRequestOptions = {
  title?: string;
  body?: string;
  baseBranch?: string;
};

export async function openPullRequest(
  ctx: GitContext,
  cwd: string,
  options: OpenPullRequestOptions = {}
): Promise<void> {
  if (!ctx.branch) return;
  const base = options.baseBranch ?? ctx.originalBranch;
  const refs = ["--head", ctx.branch, ...(base ? ["--base", base] : [])];

  async function findExisting(): Promise<boolean> {
    try {
      const url = (await runGitTool("gh", cwd, [
        "pr", "list", ...refs, "--state", "open", "--json", "url", "--jq", ".[0].url // empty",
      ])).trim();
      if (!url || url === "null") return false;
      tui.logLeft(`PR already exists for branch ${ctx.branch}: ${url}`, "success");
      return true;
    } catch {
      return false;
    }
  }

  async function create(args: string[]): Promise<void> {
    const url = (await runGitTool("gh", cwd, ["pr", "create", ...refs, ...args])).trim();
    tui.logLeft(`Opened PR for branch ${ctx.branch}${url ? `: ${url}` : "."}`, "success");
  }

  if (await findExisting()) return;
  if (options.title?.trim() && options.body?.trim()) {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "driftlock-pr-"));
    try {
      const bodyPath = path.join(tmpDir, "body.md");
      await fs.writeFile(bodyPath, options.body, "utf8");
      await create(["--title", options.title, "--body-file", bodyPath]);
      return;
    } catch (error) {
      tui.logLeft(`Could not create PR with a custom summary (${error}). Retrying with --fill.`, "warn");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  }

  try {
    await create(["--fill"]);
  } catch (error) {
    if (await findExisting()) return;
    throw new Error(`Could not open PR automatically: ${error}`);
  }
}
