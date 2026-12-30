import { constants, promises as fs } from "node:fs";
import { inspectWorktreeFile } from "../git/worktree-file";

const MAX_FILE_BYTES = 64 * 1024;
const MAX_STEP_BYTES = 256 * 1024;

export async function readSnapshots(files: string[], cwd: string): Promise<Record<string, string>> {
  const snapshots: Record<string, string> = Object.create(null);
  if (!files.length) return snapshots;
  const root = await fs.realpath(cwd);
  let remaining = MAX_STEP_BYTES;
  for (const file of new Set(files.filter(Boolean))) {
    const { absolute, stat } = await inspectWorktreeFile(root, file);
    if (!stat) {
      snapshots[file] = "[file deleted]";
      continue;
    }
    if (!stat.isFile()) {
      snapshots[file] = "[snapshot omitted: symbolic link or non-regular file]";
      continue;
    }
    if (!remaining) {
      snapshots[file] = "[snapshot omitted: step size limit reached]";
      continue;
    }

    const handle = await fs.open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const buffer = Buffer.alloc(Math.min(remaining, MAX_FILE_BYTES, stat.size));
      const { bytesRead } = await handle.read(buffer);
      const bytes = buffer.subarray(0, bytesRead);
      if (bytes.includes(0)) {
        snapshots[file] = "[snapshot omitted: binary file]";
        continue;
      }
      remaining -= bytesRead;
      const suffix = bytesRead < stat.size
        ? `\n[snapshot truncated at ${bytesRead} of ${stat.size} bytes]`
        : "";
      snapshots[file] = bytes.toString("utf8") + suffix;
    } finally {
      await handle.close();
    }
  }
  return snapshots;
}
