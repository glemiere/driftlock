import { randomUUID } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { git } from "../git/git-cli";

const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const maxBytes = 16 * 1024 * 1024;

export async function privateDirectory(cwd: string, name: "runs" | "observations" | "campaigns", create = false) {
  const root = (await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trimEnd();
  if (!path.isAbsolute(root)) throw new Error("Could not locate the Git metadata directory.");
  let dir = await fs.realpath(root);
  for (const part of ["driftlock", name]) {
    dir = path.join(dir, part);
    if (create) await fs.mkdir(dir, { mode: 0o700 }).catch(error => {
      if (error.code !== "EEXIST") throw error;
    });
    const stat = await fs.lstat(dir).catch(error => {
      if (absent(error) && !create) return;
      throw error;
    });
    if (!stat) return;
    if (!stat.isDirectory() || await fs.realpath(dir) !== dir) throw new Error(`Unsafe Driftlock directory: ${dir}`);
  }
  return dir;
}

export async function writeRecord(cwd: string, bucket: "observations" | "campaigns", value: unknown) {
  const dir = (await privateDirectory(cwd, bucket, true))!;
  const content = JSON.stringify(value) + "\n";
  if (Buffer.byteLength(content) > maxBytes) throw new Error("Record exceeds 16 MiB. Narrow the scope.");
  const file = path.join(dir, Date.now() + "-" + randomUUID() + ".json");
  const temp = file + ".tmp";
  await fs.writeFile(temp, content, { flag: "wx", mode: 0o600 });
  await fs.rename(temp, file);
  return file;
}

async function readRecord(file: string, limit: number) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > limit) return;
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit || stat.ino !== info.ino) return;
    return await handle.readFile({ encoding: "utf8" });
  } finally {
    await handle.close();
  }
}

// Read a bounded window of recent immutable entries. Invalid, incomplete or
// hand-edited records can never authorize work or disable verification.
export async function recentRecords(cwd: string, bucket: "observations" | "campaigns") {
  const dir = await privateDirectory(cwd, bucket);
  if (!dir) return [];
  const names = (await fs.readdir(dir)).filter(name => /^\d+-[a-f0-9-]{36}\.json$/.test(name));
  let remaining = 48 * 1024 * 1024;
  const values: unknown[] = [];
  for (const name of names.sort().reverse().slice(0, 200)) {
    const data = await readRecord(path.join(dir, name), Math.min(maxBytes, remaining)).catch(error => {
      if (!absent(error)) throw error;
    });
    if (!data) continue;
    remaining -= Buffer.byteLength(data);
    try { values.push(JSON.parse(data)); } catch { /* Ignore corrupt data. */ }
  }
  return values;
}
