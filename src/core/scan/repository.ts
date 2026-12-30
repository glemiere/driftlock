import { execFile } from "node:child_process";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { git } from "../git/git-cli";
import { isSourceFile, ScanLimitError, type SourceFile } from "./signals";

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
  touches: Map<string, number>;
};

const splitPaths = (output: string) => output.split("\0").filter(Boolean);
const isWithin = (file: string, dir: string) => file === dir || file.startsWith(dir + path.sep);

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
    base ? git(cwd, ["diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", base, "--"]) : "",
    head ? git(cwd, ["log", "-100", "--no-merges", "--no-renames", "--name-only", "--format=", "-z", head, "--"]) : "",
  ]);
  const inScope = (file: string) =>
    (!paths.length || paths.some(p => p === "." || file === p || file.startsWith(p + "/"))) &&
    !options.exclude.some(dir => isWithin(path.resolve(cwd, file), dir));
  const sparse = new Set<string>();
  const trackedFiles = splitPaths(tracked).map(record => {
    const file = record.slice(2);
    if (record.startsWith("S ")) sparse.add(file);
    return file;
  });
  const files = [...new Set(trackedFiles.concat(splitPaths(untracked)).filter(inScope))].sort();
  const changed = new Set(base ? splitPaths(diff + untracked).filter(inScope) : []);
  const touches = new Map<string, number>();
  for (const file of splitPaths(history)) touches.set(file, (touches.get(file) ?? 0) + 1);
  return { head, base, paths, files, sparse, changed, touches };
}

export type Sources = { files: SourceFile[]; skipped: string[] };

function checkSize(bytes: number) {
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
  const names = scope.files.filter(file => (!changedOnly || scope.changed.has(file)) && isSourceFile(file));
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
  files.sort((a, b) => Number(scope.changed.has(a.path)) - Number(scope.changed.has(b.path)));
  return { files, skipped };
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

export async function readBase(cwd: string, scope: Scope, exclude: string[], changedOnly: boolean): Promise<Sources> {
  if (!scope.base) return { files: [], skipped: [] };
  const tree = await git(cwd, ["ls-tree", "-rlz", scope.base]);
  const entries: { id: string; path: string; size: number }[] = [];
  const skipped: string[] = [];
  let bytes = 0;
  for (const record of splitPaths(tree)) {
    const tab = record.indexOf("\t");
    const file = record.slice(tab + 1);
    if ((changedOnly && !scope.changed.has(file)) || !isSourceFile(file)) continue;
    if (scope.paths.length && !scope.paths.some(p => p === "." || file === p || file.startsWith(p + "/"))) continue;
    if (exclude.some(dir => isWithin(path.resolve(cwd, file), dir))) continue;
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
  files.sort((a, b) => Number(scope.changed.has(a.path)) - Number(scope.changed.has(b.path)));
  return { files, skipped };
}
