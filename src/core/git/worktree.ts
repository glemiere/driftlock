import { constants, promises as fs } from "node:fs";
import { createHash } from "node:crypto";
import { git } from "./git-cli";
import { inspectWorktreeFile } from "./worktree-file";

export type WorktreeSnapshot = {
  files: Map<string, string | null>;
};

export type WorktreeChanges = Map<string, "tracked" | "staged-deletion" | "untracked">;

// Porcelain v1 reports paths relative to the repository root. Disable rename
// detection so both sides of a move are checked independently, and enumerate
// untracked files even when the user's status.showUntrackedFiles is "no".
export async function readWorktreeChanges(cwd: string): Promise<WorktreeChanges> {
  if ((await git(cwd, ["rev-parse", "--show-prefix"])).trim()) {
    throw new Error("Run Driftlock from the Git repository root.");
  }
  const status = await git(cwd, [
    "status", "--porcelain=v1", "-z", "--untracked-files=all",
    "--ignore-submodules=none", "--no-renames",
  ]);
  const paths: WorktreeChanges = new Map();
  for (const entry of status.split("\0")) {
    if (!entry) continue;
    const file = entry.slice(3);
    if (entry[2] !== " " || !file || file.includes("\uFFFD")) {
      throw new Error("Git returned an unreadable path.");
    }
    if (file.endsWith("/")) {
      throw new Error(`Nested repository cannot be automatically staged: ${file}`);
    }
    if (paths.has(file)) {
      throw new Error(`Both a tracked and an untracked change exist for ${file}. Inspect the worktree.`);
    }
    const status = entry.slice(0, 2);
    if (status.includes("U") || status === "DD" || status === "AA") {
      throw new Error(`Unresolved Git conflict in ${file}.`);
    }
    paths.set(file, status === "??" ? "untracked" : status === "D " ? "staged-deletion" : "tracked");
  }
  return paths;
}

export async function captureWorktreeSnapshot(
  cwd: string
): Promise<WorktreeSnapshot | null> {
  try {
    const files = new Map<string, string | null>();
    const root = await fs.realpath(cwd);
    for (const file of (await readWorktreeChanges(cwd)).keys()) {
      files.set(file, await hashFile(root, file));
    }
    return { files };
  } catch {
    // A partial snapshot cannot safely determine whether a step changed files.
    return null;
  }
}

export function diffWorktreeSnapshots(
  before: WorktreeSnapshot,
  after: WorktreeSnapshot
): string[] {
  const files = new Set([...before.files.keys(), ...after.files.keys()]);
  return [...files].filter(file => before.files.get(file) !== after.files.get(file)).sort();
}

async function hashFile(root: string, file: string): Promise<string | null> {
  const { absolute, stat } = await inspectWorktreeFile(root, file);
  if (!stat) return null;
  const hash = createHash("sha256").update(String(stat.mode)).update("\0");
  if (stat.isSymbolicLink()) {
    hash.update(await fs.readlink(absolute));
  } else if (stat.isFile()) {
    const handle = await fs.open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      for await (const chunk of handle.createReadStream()) hash.update(chunk);
    } finally {
      await handle.close();
    }
  } else {
    throw new Error(`Cannot snapshot non-file path: ${file}`);
  }
  return hash.digest("hex");
}
