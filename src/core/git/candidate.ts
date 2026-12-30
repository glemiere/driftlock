import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { git, runGitTool } from "./git-cli";
import { assertChangesInScope, assertPathsInScope, type ChangeScope } from "./git-manager";

export type Candidate = {
  base: string; tree: string; files: string[]; diff: string;
  previousTree?: string; stepDiff?: string;
};

// The reviewer needs the proposed commit, including new and deleted files.
// Use a private index so neither the real staging area nor its stat cache is
// used as the source of the review. Git applies the same filters as at commit.
async function prepareIndex(cwd: string, scope: ChangeScope) {
  const files = [...(await assertChangesInScope(cwd, scope)).keys()];
  const base = scope.gitContext?.expectedHead ?? "HEAD";
  if (!files.length) return { tree: (await git(cwd, ["rev-parse", base + "^{tree}"])).trim(), files };

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "driftlock-index-"));
  const index = path.join(dir, "index");
  const run = (...args: string[]) => runGitTool("git", cwd, args, index);
  try {
    await run("read-tree", base);
    await run("--literal-pathspecs", "add", "-A", "--", ...files);
    const staged = await run("diff", "--cached", "--name-only", "--no-renames", "-z", base, "--");
    const paths = staged.split("\0").filter(Boolean);
    assertPathsInScope(cwd, paths, scope);
    return { tree: (await run("write-tree")).trim(), files: paths };
  } finally {
    await fs.rm(dir, { force: true, recursive: true });
  }
}

export async function captureCandidate(cwd: string, scope: ChangeScope): Promise<Candidate> {
  const base = scope.gitContext?.expectedHead ?? (await git(cwd, ["rev-parse", "HEAD"])).trim();
  const { tree, files } = await prepareIndex(cwd, scope);
  const reverted = scope.approvedFiles?.filter(file => !files.includes(file));
  if (reverted?.length) throw new Error(`An earlier approved change was undone: ${reverted.join(", ")}`);
  const changesSince = (from: string) => git(cwd, [
    "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames",
    "--unified=5", "--src-prefix=a/", "--dst-prefix=b/", from, tree, "--",
  ]);
  const diff = await changesSince(base);
  const previousTree = scope.approvedTree;
  const stepDiff = previousTree ? await changesSince(previousTree) : undefined;
  // A truncated diff, a binary marker, or invalid UTF-8 cannot support an
  // independent semantic review. Ask for smaller work instead of guessing.
  const combined = diff + (stepDiff ?? "");
  if (Buffer.byteLength(combined) > 256 * 1024 || combined.includes("\uFFFD") || /^Binary files .* differ$/m.test(combined)) {
    throw new Error("Cannot review the complete Git diff. Split the plan or handle binary changes manually.");
  }
  return { base, tree, files, diff, previousTree, stepDiff };
}

export async function assertCandidate(cwd: string, scope: ChangeScope, expected: string): Promise<void> {
  if ((await prepareIndex(cwd, scope)).tree !== expected) {
    throw new Error("The working tree changed after review. Refusing to commit unreviewed content.");
  }
}
