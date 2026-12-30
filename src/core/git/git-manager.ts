import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { progress } from "../utils/progress";
import { git, runGitTool } from "./git-cli";
import { readWorktreeChanges, type WorktreeChanges } from "./worktree";

export type GitContext = {
  originalBranch?: string;
  originalHead?: string;
  branch?: string;
  didCreateBranch?: boolean;
  expectedHead?: string;
  worktree?: string;
};

export type ChangeScope = {
  allowedPaths?: readonly string[];
  excludePaths?: readonly string[];
  gitContext?: GitContext;
  seenTrees?: Set<string>;
  approvedBase?: string;
  approvedTree?: string;
  approvedFiles?: string[];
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

export async function ensureDriftlockBranch(cwd: string, isolated = false): Promise<GitContext> {
  const originalBranch = await currentBranch(cwd);
  const originalHead = await currentHead(cwd);
  const branch = makeBranchName();
  const ctx: GitContext = { originalBranch, originalHead, branch, didCreateBranch: true, expectedHead: originalHead };
  if (isolated) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "driftlock-worktree-")));
    const worktree = path.join(root, "checkout");
    try {
      await git(cwd, ["worktree", "add", "-b", branch, worktree, originalHead]);
      ctx.worktree = worktree;
    } catch (error) {
      await fs.rmdir(root).catch(() => undefined);
      throw new Error(`Could not create the isolated checkout at ${worktree}. ${error}`);
    }
  } else {
    await git(cwd, ["switch", "--no-overwrite-ignore", "--create", branch, originalHead]);
  }
  await assertExpectedCheckout(ctx.worktree ?? cwd, ctx);
  progress.log(`Driftlock branch ${branch} in ${ctx.worktree ?? cwd}`, "success");
  return ctx;
}

export async function resumeDriftlockBranch(cwd: string, branch: string, base: string, tip: string): Promise<GitContext> {
  const originalBranch = await currentBranch(cwd);
  if (await currentHead(cwd) !== base || (await git(cwd,["rev-parse","--verify","refs/heads/"+branch])).trim() !== tip) {
    throw new Error("Campaign branch or base moved since its last verified checkpoint.");
  }
  await git(cwd,["switch","--no-overwrite-ignore","--no-guess","--",branch]);
  return { branch, originalBranch, originalHead:base, didCreateBranch:true, expectedHead:tip };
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
  if (ctx.worktree) {
    await assertCleanWorkingTree(ctx.worktree, ctx);
    await git(cwd, ["worktree", "remove", "--", ctx.worktree]);
    await fs.rmdir(path.dirname(ctx.worktree)).catch(() => undefined);
    return;
  }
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
  progress.log(`Restored checkout: ${ctx.originalBranch ?? ctx.originalHead}`, "success");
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
  if (!changes.size) {
    if (scope.approvedTree && scope.approvedTree !== (await git(cwd, ["rev-parse", "HEAD^{tree}"])).trim()) {
      throw new Error("Reviewed changes disappeared before commit.");
    }
    return false;
  }
  // A staged deletion no longer has an index entry for git add to match.
  const files = [...changes].filter(([, kind]) => kind !== "staged-deletion").map(([file]) => file);
  if (files.length) await git(cwd, ["--literal-pathspecs", "add", "-A", "--", ...files]);
  await assertChangesInScope(cwd, scope);
  const candidate = (await git(cwd, ["write-tree"])).trim();
  if (scope.approvedTree && scope.approvedTree !== candidate) {
    throw new Error("The staged Git tree differs from the reviewed and tested tree.");
  }
  const staged = await git(cwd, ["diff", "--cached", "--name-only", "-z", "HEAD", "--"]);
  if (!staged) {
    await assertCleanWorkingTree(cwd);
    return false;
  }

  // Different auditors can propose opposite changes in different words.
  // Compare the actual staged snapshot against every previous checkpoint.
  if (scope.seenTrees) {
    scope.seenTrees.add((await git(cwd, ["rev-parse", "HEAD^{tree}"])).trim());
    if (scope.seenTrees.has(candidate)) return "repeated";
  }
  await git(cwd, ["commit", "-m", message]);
  // Resolve HEAD once. Verify that immutable object and use the very same
  // ID as the next checkpoint and push source, even if a ref moves meanwhile.
  const commit = await currentHead(cwd);
  const proof = await git(cwd, ["show", "-s", "--no-show-signature", "--format=%T %P", commit, "--"]);
  const [tree, parent, extraParent] = proof.trim().split(" ");
  if (tree !== candidate) {
    throw new Error("The commit changed the reviewed tree. Inspect the local commit and Git hooks before publishing.");
  }
  const ctx = scope.gitContext;
  if (!parent || extraParent || (ctx?.expectedHead && parent !== ctx.expectedHead)) {
    throw new Error("Unexpected parent for the Driftlock commit. Inspect the branch before continuing.");
  }
  const committed = await git(cwd, ["diff", "--no-renames", "--name-only", "-z", parent, commit, "--"]);
  assertPathsInScope(cwd, committed.split("\0").filter(Boolean), scope);
  await assertCleanWorkingTree(cwd, { ...ctx, expectedHead: commit });
  if (ctx?.branch) ctx.expectedHead = commit;
  return true;
}

export async function pushBranch(ctx: GitContext, cwd: string): Promise<boolean> {
  if (!ctx.branch) return false;
  try {
    if (ctx.expectedHead) {
      const tip = await git(cwd, ["rev-parse", "--verify", `refs/heads/${ctx.branch}`]);
      if (tip.trim() !== ctx.expectedHead) throw new Error("The audit branch changed before push.");
    }
    // A concurrent branch move between verification and push must never
    // publish an unverified tip.
    if (!ctx.expectedHead) throw new Error("No verified commit to push.");
    await git(cwd, ["push", "origin", `${ctx.expectedHead}:refs/heads/${ctx.branch}`]);
    progress.log(`Pushed branch ${ctx.branch} to origin.`, "success");
    return true;
  } catch (error) {
    progress.log(`Failed to push branch ${ctx.branch}: ${error}`, "warn");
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
      progress.log(`PR already exists for branch ${ctx.branch}: ${url}`, "success");
      return true;
    } catch {
      return false;
    }
  }

  async function create(args: string[]): Promise<void> {
    const url = (await runGitTool("gh", cwd, ["pr", "create", ...refs, ...args])).trim();
    progress.log(`Opened PR for branch ${ctx.branch}${url ? `: ${url}` : "."}`, "success");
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
      progress.log(`Could not create PR with a custom summary (${error}). Retrying with --fill.`, "warn");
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
