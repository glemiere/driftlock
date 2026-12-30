import { execFile } from "node:child_process";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { git } from "../git/git-cli";
import { isScannable, ScanLimitError, type SourceFile } from "./signals";

const MAX_FILE = 512 * 1024;
const MAX_SOURCE = 64 * 1024 * 1024;

export type ScopeOptions = { since?: string; path?: string[]; exclude: string[] };
export type Scope = {
  head: string | null;
  base: string | null;
  paths: string[];
  files: string[];
  sparse: Set<string>;
  changed: Set<string>;
  deleted?: Set<string>;
  touches: Map<string, number>;
  cochanges?: { path: string; related: string; commits: number }[];
};

const splitPaths = (output: string) => output.split("\0").filter(Boolean);
const isWithin = (file: string, dir: string) => file === dir || file.startsWith(dir + path.sep);

// Apply the same literal scope to the worktree and every historical tree.
function selection(cwd: string, paths: string[], exclude: string[]) {
  return (file: string) =>
    (!paths.length || paths.some(p => p === "." || file === p || file.startsWith(p + "/"))) &&
    !exclude.some(dir => isWithin(path.resolve(cwd, file), dir));
}

export async function resolveScope(cwd: string, options: ScopeOptions): Promise<Scope> {
  if ((await git(cwd, ["rev-parse", "--show-prefix"])).trim()) {
    throw new Error("Run Driftlock from the Git repository root.");
  }
  const paths = (options.path ?? []).map(file => {
    const rel = path.relative(cwd, path.resolve(cwd, file));
    if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
      throw new Error(`Path is outside the repository: ${file}`);
    }
    return rel.split(path.sep).join("/") || ".";
  });
  const head = (await git(cwd, ["rev-parse", "--revs-only", "HEAD"])).trim() || null;
  const base = options.since === undefined ? null :
    (await git(cwd, ["rev-parse", "--verify", "--end-of-options", options.since + "^{commit}"])).trim();
  const [tracked, untracked, diff, history] = await Promise.all([
    git(cwd, ["ls-files", "-zt", "--cached"]),
    git(cwd, ["ls-files", "-z", "--others", "--exclude-standard"]),
    base ? git(cwd, ["diff", "--no-ext-diff", "--no-renames", "--name-status", "-z", base, "--"]) : "",
    head ? git(cwd, ["log", "-100", "--no-merges", "--no-renames", "--name-only", "--format=%x00", "-z", head, "--"]) : "",
  ]);
  const inScope = selection(cwd, paths, options.exclude);
  const sparse = new Set<string>();
  const trackedFiles = splitPaths(tracked).map(record => {
    const file = record.slice(2);
    if (record.startsWith("S ")) sparse.add(file);
    return file;
  });
  const added = splitPaths(untracked).filter(inScope);
  const changed = new Set<string>(base ? added : []);
  const deleted = new Set<string>();
  const changes = splitPaths(diff);
  for (let i = 0; i < changes.length; i += 2) {
    const file = changes[i + 1];
    if (!inScope(file)) continue;
    if (changes[i] === "D" && !changed.has(file)) deleted.add(file);
    changed.add(file);
  }
  const files = [...new Set(trackedFiles.filter(f => inScope(f) && !deleted.has(f)).concat(added))].sort();
  const { touches, cochanges } = activity(history, new Set(files));
  return { head, base, paths, files, sparse, changed, deleted, touches, cochanges };
}

// Large sweeping changes say little about coupling and create quadratic noise.
// Two NULs plus Git's formatting newline delimit commits even with odd paths.
function activity(history: string, selected: Set<string>) {
  const touches = new Map<string, number>();
  const pairs = new Map<string, number>();
  for (const group of history.split("\0\0\n")) {
    const paths = splitPaths(group);
    const relevant = paths.filter(name => selected.has(name));
    for (const file of relevant) touches.set(file, (touches.get(file) ?? 0) + 1);
    if (paths.length > 30) continue;
    for (let i = 0; i < relevant.length; i++) for (let j = 0; j < i; j++) {
      const key = relevant[j] + "\0" + relevant[i];
      pairs.set(key, (pairs.get(key) ?? 0) + 1);
    }
  }
  const cochanges = [...pairs].filter(([, n]) => n >= 3).sort((a, b) => b[1] - a[1])
    .slice(0, 50).map(([key, commits]) => {
      const [path, related] = key.split("\0");
      return { path, related, commits };
    });
  return { touches, cochanges };
}

export type Sources = { files: SourceFile[]; skipped: string[] };

export function checkSize(bytes: number) {
  if (bytes > MAX_SOURCE) {
    throw new ScanLimitError("Over 64 MiB of source. Narrow the scan using --path or configure exclude.");
  }
}

async function readSource(cwd: string, file: string): Promise<Buffer | undefined> {
  const full = path.resolve(cwd, file);
  const info = await fs.lstat(full);
  // Tracked files can sit under a directory replaced by a symlink.
  if (info.isSymbolicLink() || await fs.realpath(full) !== full) return;
  if (!info.isFile() || info.size > MAX_FILE) return;
  const handle = await fs.open(full, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export async function readCurrent(cwd: string, scope: Scope, changedOnly: boolean): Promise<Sources> {
  const root = await fs.realpath(cwd);
  const files: SourceFile[] = [];
  const skipped: string[] = [];
  let bytes = 0;
  const names = scope.files.filter(file => (!changedOnly || scope.changed.has(file)) && isScannable(file));
  for (let start = 0; start < names.length; start += 24) {
    const batch = names.slice(start, start + 24);
    const results = await Promise.all(batch.map(async name => {
      try {
        if (scope.sparse.has(name)) return undefined;
        return await readSource(root, name);
      } catch (error) {
        if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
        throw error;
      }
    }));
    results.forEach((data, i) => {
      if (data === null) return; // unstaged deletion
      if (!data || data.includes(0)) {
        skipped.push(batch[i]);
        return;
      }
      checkSize(bytes += data.length);
      files.push({ path: batch[i], text: data.toString("utf8") });
    });
  }
  // Index unchanged originals first so newly copied code is flagged on the copy.
  sortSources(files, scope.changed);
  return { files, skipped };
}

export function sortSources(files: SourceFile[], changed: Set<string>) {
  files.sort((a, b) => Number(changed.has(a.path)) - Number(changed.has(b.path)) ||
    (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

// Request blobs by object ID, never by user-controlled revision:path syntax.
// Batch plumbing avoids a process per file and never checks out the base.
function readBlobs(cwd: string, ids: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile("git", ["cat-file", "--batch"], {
      cwd, encoding: "buffer", maxBuffer: MAX_SOURCE + ids.length * 100,
    }, (error, output) => error ? reject(error) : resolve(output));
    child.stdin?.on("error", reject);
    child.stdin?.end(ids.join("\n") + "\n");
  });
}

export async function readBase(
  cwd: string, scope: Scope, exclude: string[], changedOnly: boolean, exactFiles?: ReadonlySet<string>
): Promise<Sources> {
  if (!scope.base) return { files: [], skipped: [] };
  const tree = await git(cwd, ["ls-tree", "-rlz", scope.base]);
  const inScope = selection(cwd, scope.paths, exclude);
  const entries: { id: string; path: string; size: number }[] = [];
  const skipped: string[] = [];
  let bytes = 0;
  for (const record of splitPaths(tree)) {
    const tab = record.indexOf("\t");
    const file = record.slice(tab + 1);
    if (exactFiles ? !exactFiles.has(file) : !isScannable(file)) continue;
    if (changedOnly && !scope.changed.has(file)) continue;
    if (!inScope(file)) continue;
    const [mode, type, id, rawSize] = record.slice(0, tab).split(/\s+/);
    const size = Number(rawSize);
    if (scope.sparse.has(file) || type !== "blob" || !mode.startsWith("100") || size > MAX_FILE) {
      skipped.push(file);
      continue;
    }
    checkSize(bytes += size);
    entries.push({ id, path: file, size });
  }
  const files: SourceFile[] = [];
  if (entries.length) {
    const output = await readBlobs(cwd, entries.map(entry => entry.id));
    let offset = 0;
    for (const { id, size, path: file } of entries) {
      const header = output.indexOf(10, offset);
      if (header < 0 || output.toString("ascii", offset, header) !== `${id} blob ${size}` ||
        output[header + size + 1] !== 10) {
        throw new Error(`Could not read base version of ${file}`);
      }
      const data = output.subarray(header + 1, header + 1 + size);
      if (data.includes(0)) skipped.push(file);
      else files.push({ path: file, text: data.toString("utf8") });
      offset = header + size + 2;
    }
  }
  sortSources(files, scope.changed);
  return { files, skipped };
}
