import { promises as fs } from "node:fs";
import { runCommand } from "../utils/run-commands";
import { git } from "./git-cli";
import { assertChangesInScope, assertCleanWorkingTree, type ChangeScope } from "./git-manager";
import { inspectWorktreeFile } from "./worktree-file";

export type AppliedPatch = {
  patch: string;
  description?: string;
};

export async function rollbackPatches(
  patches: AppliedPatch[],
  cwd: string
): Promise<void> {
  const reversed = [...patches].reverse();
  for (const entry of reversed) {
    const result = await runCommand("git apply -R", cwd, { input: entry.patch });
    if (!result.ok) {
      const reason = result.stderr || result.stdout || `exit code ${result.code}`;
      throw new Error(
        `Failed to rollback patch${entry.description ? ` (${entry.description})` : ""}: ${reason}`
      );
    }
  }
}

export async function rollbackWorkingTree(cwd: string, scope: ChangeScope = {}): Promise<void> {
  const changes = await assertChangesInScope(cwd, scope);
  const root = await fs.realpath(cwd);
  const tracked: string[] = [];
  const untracked: string[] = [];

  // Validate the entire change set before undoing anything. Never recurse
  // through a directory or use a wildcard to remove newly created files.
  for (const [file, kind] of changes) {
    const { absolute, stat } = await inspectWorktreeFile(root, file);
    if (stat && !stat.isFile() && !stat.isSymbolicLink()) {
      throw new Error(`Cannot automatically roll back non-file path: ${file}`);
    }
    if (kind === "untracked") untracked.push(absolute);
    else tracked.push(file);
  }

  if (tracked.length) {
    await git(cwd, [
      "--literal-pathspecs", "restore", "--source=HEAD", "--staged", "--worktree", "--", ...tracked,
    ]);
  }
  for (const file of untracked) await fs.unlink(file);
  await assertCleanWorkingTree(cwd, scope.gitContext);
}
