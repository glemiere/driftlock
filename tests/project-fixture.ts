import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { git } from "../src/core/git/git-cli";

// Isolate user hooks, signing and Git identity in a short-lived repository.
export async function projectFixture(files: Record<string, string>) {
  const original = process.cwd();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "driftlock-project-"));
  const root = path.join(dir, "repo");
  await fs.mkdir(root);
  const run = (...args: string[]) => git(root, args);
  await run("init", "-b", "main");
  for (const [key, value] of Object.entries({
    "user.name": "Fixture", "user.email": "test@example.invalid", "commit.gpgsign": "false", "core.hooksPath": ".git/no-hooks",
  })) await run("config", key, value);
  const write = async (files: Record<string, string>) => {
    for (const [file, text] of Object.entries(files)) {
      const target = path.join(root, file);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, text);
    }
  };
  const commit = async (files: Record<string, string>) => {
    await write(files);
    await run("add", ".");
    await run("commit", "-m", "fixture");
    return (await run("rev-parse", "HEAD")).trim();
  };
  const head = await commit(files);
  process.chdir(root);
  const dispose = async () => {
    process.chdir(original);
    await fs.rm(dir, { recursive: true, force: true });
  };
  return { root, dir, run, write, commit, head, dispose };
}
