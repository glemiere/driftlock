import { git } from "../git/git-cli";

export class Reversal extends Error { }

// A full tree check misses A1→A2, B1→B2, A2→A1. Track the file mode
// together with the blob so creations, deletions and chmods count as well.
export class ChangeHistory {
  readonly trees = new Set<string>();
  private files = new Map<string, Set<string>>();
  private pending?: { tree: string; changes: { path: string; before: string; after: string }[] };

  async inspect(cwd: string, base: string, tree: string) {
    if (this.trees.has(tree)) throw new Reversal("Would recreate an earlier Git tree in this run.");
    const diff = await git(cwd, ["diff", "--raw", "--no-abbrev", "--no-renames", "--no-ext-diff", "-z", base, tree, "--"]);
    const records = diff.split("\0");
    const changes = [];
    for (let i = 0; i < records.length - 1; i += 2) {
      const [from, to, oldBlob, newBlob] = records[i].slice(1).split(" ");
      const path = records[i + 1];
      if (!newBlob || !path) throw new Error("Cannot check file history for this candidate.");
      const after = to + newBlob;
      if (this.files.get(path)?.has(after)) throw new Reversal(`Would restore an earlier version of ${path} in this run.`);
      changes.push({ path, before: from + oldBlob, after });
    }
    this.pending = { tree, changes };
  }

  committed(tree: string) {
    if (this.pending?.tree !== tree) return;
    for (const { path, before, after } of this.pending.changes) {
      const seen = this.files.get(path) ?? new Set<string>();
      seen.add(before).add(after);
      this.files.set(path, seen);
    }
    this.pending = undefined;
  }
}
