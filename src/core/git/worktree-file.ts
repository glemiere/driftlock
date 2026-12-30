import { promises as fs, type Stats } from "node:fs";
import path from "node:path";

/** Resolve a Git path without following a replaced directory outside the checkout. */
export async function inspectWorktreeFile(
  root: string,
  file: string
): Promise<{ absolute: string; stat: Stats | null }> {
  const absolute = path.resolve(root, file);
  const relative = path.relative(root, absolute);
  if (
    !relative || path.isAbsolute(relative) ||
    relative.split(path.sep).some(part => part === ".." || part.toLowerCase() === ".git")
  ) {
    throw new Error(`Invalid worktree path: ${file}`);
  }

  try {
    const parent = path.dirname(absolute);
    if (parent !== root && await fs.realpath(parent) !== parent) {
      throw new Error(`Cannot follow a symbolic link in the path to ${file}.`);
    }
    return { absolute, stat: await fs.lstat(absolute) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { absolute, stat: null };
    throw error;
  }
}
