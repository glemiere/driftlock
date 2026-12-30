import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { formatScan, toSarif } from "../src/cli/commands/scan";
import { scan } from "../src/core/scan/scan";

const suppression = "// @ts-ignore\n";
const conflict = "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feature\n";
const block = Array.from({ length: 12 }, (_, i) => `store.record("item-${i}", items[${i}]);`).join("\n");

jest.setTimeout(30000);

describe("offline scan in a temporary Git repository", () => {
  let cwd: string;
  const git = async (...args: string[]) => (await promisify(execFile)("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=.git/no-hooks", ...args,
  ], { cwd })).stdout;
  async function write(file: string, text: string) {
    const target = path.join(cwd, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, text);
  }
  async function commit() {
    await git("add", ".");
    await git("commit", "-m", "fixture");
  }
  const state = () => Promise.all([
    git("status", "--porcelain=v2", "--branch", "-z"),
    git("diff", "--cached"), git("diff"), git("show-ref"),
  ]);

  beforeEach(async () => {
    cwd = await fs.mkdtemp(path.join(os.tmpdir(), "driftlock-scan-"));
    await git("init", "-b", "main");
  });
  afterEach(async () => {
    await fs.rm(cwd, { recursive: true, force: true });
  });

  it("compares staged, unstaged and untracked work with a commit without changing Git state", async () => {
    await write("src/original.ts", block);
    await write("src/old.ts", suppression);
    await write("src/hot.ts", suppression + "run();\n");
    await commit();
    const base = (await git("rev-parse", "HEAD")).trim();
    await write("src/hot.ts", suppression + "changed();\n");
    await write("src/unmerged.ts", conflict);
    await commit();
    await write("src/hot.ts", "\n" + suppression + "changed();\n" + suppression);
    await git("add", "src/hot.ts");
    await write("src/old.ts", "fixed();\n");
    await write("src/a copy #1.ts", "\n" + block);

    const before = await state();
    const { report } = await scan(cwd, { since: "HEAD~1", exclude: [] });
    expect(await state()).toEqual(before);
    expect(report).toMatchObject({
      head: (await git("rev-parse", "HEAD")).trim(),
      base,
      filesScanned: 5,
      // The original suppression covered run(), not changed().
      existing: 0,
      findings: [
        { rule: "merge-conflict", path: "src/unmerged.ts" },
        { rule: "suppression", path: "src/hot.ts", line: 2 },
        { rule: "suppression", path: "src/hot.ts", line: 4 },
        { rule: "duplicate-block", path: "src/a copy #1.ts", related: { path: "src/original.ts" } },
      ],
      resolved: [
        { rule: "suppression", path: "src/hot.ts", line: 1 },
        { rule: "suppression", path: "src/old.ts" },
      ],
      hotspots: [{ path: "src/hot.ts", commits: 2 }],
    });
    expect(formatScan(report, 1)).toContain("3 more");
    expect(formatScan(report, 4)).toContain("Matches src/original.ts:1");
    expect(toSarif(report).runs[0].results).toMatchObject([
      { level: "error" },
      { level: "warning" },
      { level: "warning" },
      {
        ruleId: "duplicate-block",
        locations: [{ physicalLocation: {
          artifactLocation: { uri: "src/a%20copy%20%231.ts" }, region: { startLine: 2 },
        } }],
        relatedLocations: [{ physicalLocation: { artifactLocation: { uri: "src/original.ts" } } }],
      },
    ]);
  });

  it("separates growth, reductions, and genuinely new work in the report", async () => {
    await write("original.ts", block);
    await write("copy.ts", block.split("\n").slice(0, 10).join("\n"));
    await write("big.ts", "// note\n".repeat(505));
    await commit();
    await write("copy.ts", block);
    await write("big.ts", "// note\n".repeat(501));
    await write("call.ts", suppression + "run();");
    const { report } = await scan(cwd, { since: "HEAD", exclude: [] });
    expect(report).toMatchObject({
      grew: 1, existing: 1,
      findings: expect.arrayContaining([
        expect.objectContaining({ rule: "duplicate-block", previousSize: 10, size: 12 }),
        expect.objectContaining({ rule: "suppression" }),
      ]),
      reduced: [{ rule: "large-file", previousSize: 505, size: 501 }],
    });
    expect(formatScan(report, 2)).toContain("1 new  ·  1 grew  ·  1 existing  ·  0 resolved");
  });

  it("applies path and exclusion boundaries to both snapshots, including deletions", async () => {
    await write("src/skip/old.ts", conflict);
    await write("src/old.ts", suppression);
    await write("src2/old.ts", conflict);
    await commit();
    await git("rm", "src/old.ts", "src/skip/old.ts", "src2/old.ts");
    await write("src/skip/new.ts", conflict);
    await write("src/skipper/new.ts", suppression + "fresh();\n");
    await write("src2/new.ts", conflict);
    await write("extra.py", "# noqa");
    const { report } = await scan(cwd, {
      path: ["./src/", "extra.py"], since: "HEAD", exclude: [path.join(cwd, "src/skip")],
    });
    expect(report.filesScanned).toBe(2);
    expect(report.findings.map(f => f.path).sort()).toEqual(["extra.py", "src/skipper/new.ts"]);
    expect(report.resolved).toMatchObject([{ path: "src/old.ts" }]);
  });

  it("scans an unborn branch, skips ignored, binary and linked files, and escapes terminal controls", async () => {
    await write(".gitignore", "local/\n");
    await write("local/ignored.ts", conflict);
    await write("binary.ts", "\0" + conflict);
    await fs.symlink("local/ignored.ts", path.join(cwd, "link.ts"));
    await write("line\nbreak.ts", suppression);
    const { report } = await scan(cwd, { exclude: [] });
    expect(report).toMatchObject({
      head: null, base: null, filesScanned: 1, skipped: ["binary.ts", "link.ts"],
      findings: [{ path: "line\nbreak.ts" }], resolved: [], hotspots: [],
    });
    expect(formatScan(report, 1)).toContain("line break.ts:1");
  });

  it("skips sparse paths on both sides without claiming they were fixed", async () => {
    await write("hidden/app.ts", suppression);
    await write("visible/app.ts", suppression);
    await commit();
    await git("sparse-checkout", "set", "--cone", "visible");
    const { report } = await scan(cwd, { since: "HEAD", exclude: [] });
    expect(report).toMatchObject({
      skipped: ["hidden/app.ts"], skippedInBase: ["hidden/app.ts"],
      existing: 1, resolved: [], findings: [], filesScanned: 1,
    });
  });

  it("rejects unknown references and paths outside the repository", async () => {
    await expect(scan(cwd, { since: "--help", exclude: [] })).rejects.toThrow(/rev-parse/);
    await expect(scan(cwd, { path: ["../outside"], exclude: [] })).rejects.toThrow(/outside/);
  });
});
