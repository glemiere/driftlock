import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { readSnapshots } from "../src/core/step/snapshots";

describe("validator snapshots", () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await fs.mkdtemp(path.join(os.tmpdir(), "driftlock-snapshots-"));
  });
  afterEach(async () => {
    await fs.rm(cwd, { recursive: true, force: true });
  });

  it("identifies missing files, omits binary data and bounds each file and the whole step", async () => {
    const large = ["1", "2", "3", "4", "5"];
    for (const name of large) await fs.writeFile(path.join(cwd, name), "a".repeat(100_000));
    await fs.writeFile(path.join(cwd, "bin"), Buffer.from([0, 1, 2]));
    await fs.writeFile(path.join(cwd, "__proto__"), "ok");
    await fs.writeFile(path.join(cwd, "empty"), "");
    const snapshots = await readSnapshots(["missing", "bin", "empty", "__proto__", ...large], cwd);
    expect(snapshots.missing).toBe("[file deleted]");
    expect(snapshots.bin).toMatch(/binary/);
    expect(snapshots.empty).toBe("");
    expect(snapshots.__proto__).toBe("ok");
    expect(snapshots["1"]).toMatch(/truncated at 65536 of 100000 bytes/);
    expect(snapshots["5"]).toMatch(/step size limit/);
  });

  it("does not send symlink targets, paths outside the workspace, or Git metadata", async () => {
    await fs.mkdir(path.join(cwd, "private"));
    await fs.writeFile(path.join(cwd, "private", "text"), "hidden");
    await fs.symlink("private/text", path.join(cwd, "link"));
    await fs.symlink("private", path.join(cwd, "dirlink"), "dir");
    const snapshots = await readSnapshots(["link"], cwd);
    expect(snapshots.link).toMatch(/symbolic link/);
    expect(snapshots.link).not.toContain("hidden");
    await expect(readSnapshots(["dirlink/text"], cwd)).rejects.toThrow(/symbolic link/);
    await expect(readSnapshots(["../outside"], cwd)).rejects.toThrow(/Invalid worktree path/);
    await expect(readSnapshots([".git/config"], cwd)).rejects.toThrow(/Invalid worktree path/);
  });
});
