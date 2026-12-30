import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { LeadQueue } from "../src/core/plan/leads";
import type { Scope } from "../src/core/scan/repository";
import { inFocus } from "../src/core/plan/plan-utils";
import { jest } from "@jest/globals";
import * as repository from "../src/core/scan/repository";
import { ScanLimitError } from "../src/core/scan/signals";

const block = Array.from({ length: 12 }, (_, i) => `store.record("sample-${i}", values[${i}]);`).join("\n");
let root: string;
let scope: Scope;
const write = (name: string, value: string) => fs.writeFile(path.join(root, name), value);

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "driftlock-leads-"));
  scope = {
    base: null, head: null, paths: [], sparse: new Set(),
    files: ["a.ts", "b.ts", "c.ts"], changed: new Set(["b.ts"]),
    touches: new Map([["a.ts", 1], ["b.ts", 2], ["c.ts", 5]]),
  };
  await write("a.ts", block);
  await write("b.ts", block);
  await write("c.ts", "// @ts-ignore\nfn();");
});

afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

it("indexes unchanged context while restricting edit suggestions to the original file set", async () => {
  const queue = new LeadQueue(scope, { paths: [], changedFiles: ["b.ts"] }, []);
  await queue.initialize(root);
  const focus = queue.focus("quality");
  expect(inFocus("a.ts", focus)).toBe(false);
  expect(focus.hints).toMatchObject({
    findings: [{ rule: "duplicate-block", path: "b.ts", related: { path: "a.ts" } }],
  });
  await write("b.ts", "unique();");
  await queue.refresh(root, ["b.ts"]);
  expect(queue.focus("quality").hints).toMatchObject({ findings: [] });
  await write("b.ts", block);
  await queue.refresh(root, ["b.ts"]);
  expect(queue.focus("quality").hints).toMatchObject({ findings: [{ rule: "duplicate-block", path: "b.ts" }] });
});

it("prioritizes verification paths across test naming conventions", async () => {
  const tests = ["test_users.py", "reader_test.go", "ImporterTest.java", "helper.spec.ts"];
  for (const file of tests) {
    await write(file, "");
    scope.files.push(file);
    scope.touches.set(file, 1);
  }
  const queue = new LeadQueue(scope, { paths: [] }, []);
  await queue.initialize(root);
  const { hotspots } = queue.focus("verification").hints as { hotspots: { path: string }[] };
  expect(hotspots.slice(0, tests.length).map(item => item.path).sort()).toEqual(tests.sort());
});

it("rotates leads per auditor and refreshes copies when an original changes", async () => {
  const queue = new LeadQueue(scope, { paths: [] }, []);
  await queue.initialize(root);
  queue.observe("quality", ["c.ts"]);
  expect(queue.focus("quality").hints).toMatchObject({ findings: [{ path: "b.ts" }, { path: "c.ts" }] });
  expect(queue.focus("complexity").hints).toMatchObject({ findings: [{ path: "c.ts" }, { path: "b.ts" }] });
  await write("a.ts", "newOriginal();");
  await queue.refresh(root, ["a.ts"]);
  expect(queue.focus("quality").hints).toMatchObject({ findings: [{ path: "c.ts" }] });
  expect(queue.summary("quality")).toContain("1/3 files");
  await write("c.ts", "<<<<<<< HEAD\none\n=======\ntwo\n>>>>>>> other\n");
  await queue.refresh(root, ["c.ts"]);
  expect(queue.focus("quality").priorityLeads).toEqual(["c.ts"]);
  expect(queue.summary("quality")).toContain("0/3 files");
});

it("gives routine findings to the most relevant selected specialist and shares urgent coverage", async () => {
  const queue = new LeadQueue(scope, { paths: [] }, []);
  await queue.initialize(root);
  queue.assign(["quality", "verification", "consolidation"]);
  expect(queue.focus("consolidation").targets?.map(item => item.rule)).toEqual(["duplicate-block"]);
  expect(queue.focus("verification").targets?.map(item => item.rule)).toEqual(["suppression"]);
  expect(queue.focus("quality").targets).toEqual([]);
  expect(queue.summary("quality")).toContain("0 leads outside");
  queue.assign(["quality", "modularity"]);
  expect(queue.focus("quality").targets?.map(item => item.rule)).toEqual(["suppression"]);
  expect(queue.focus("modularity").targets?.map(item => item.rule)).toEqual(["duplicate-block"]);
  await write("c.ts", "<<<<<<< ours\none\n=======\ntwo\n>>>>>>> theirs\n");
  await queue.refresh(root, ["c.ts"]);
  for (const name of ["quality", "modularity"]) expect(queue.focus(name).priorityLeads).toEqual(["c.ts"]);
  queue.assign(["quality"]);
  expect(queue.focus("quality").targets).toHaveLength(2);
});

it("retains a hidden overlapping window when its first indexed instance disappears", async () => {
  const rows = Array.from({ length: 15 }, (_, i) => `store.record("row-${i}", values[${i}]);`);
  scope.files.push("d.ts");
  scope.changed.clear();
  await write("a.ts", rows.slice(0, 10).join("\n"));
  await write("b.ts", rows.slice(5).join("\n"));
  await write("c.ts", rows.join("\n"));
  const incremental = new LeadQueue(scope, { paths: [] }, []);
  await incremental.initialize(root);
  await write("b.ts", "unique();");
  await incremental.refresh(root, ["b.ts"]);
  await write("d.ts", rows.slice(5).join("\n"));
  await incremental.refresh(root, ["d.ts"]);
  const fresh = new LeadQueue(scope, { paths: [] }, []);
  await fresh.initialize(root);
  expect(incremental.focus("quality").targets).toEqual(fresh.focus("quality").targets);
  expect(incremental.focus("quality").targets).toHaveLength(2);
});

it("suggests quieter files per directory and rotates independently without expanding the edit boundary", async () => {
  const files = ["a.ts", "b.ts", "docs/guide.md", "src/model.ts", "outside.ts", ".env"];
  await fs.mkdir(path.join(root, "src"));
  await fs.mkdir(path.join(root, "docs"));
  for (const file of files) await write(file, "no static findings");
  const queue = new LeadQueue({ ...scope, files, touches: new Map() },
    { paths: [], changedFiles: files.filter(file => file !== "outside.ts") }, []);
  await queue.initialize(root);
  expect(queue.focus("quality").hints).toMatchObject({ uncovered: ["a.ts", "src/model.ts"] });
  queue.observe("quality", ["a.ts"]);
  expect(queue.focus("quality").hints).toMatchObject({ uncovered: ["b.ts", "src/model.ts"] });
  expect(queue.focus("documentation").hints).toMatchObject({ uncovered: ["a.ts", "docs/guide.md", "src/model.ts"] });
});

it("compares refreshed signals against the same baseline once, including pre-existing copies", async () => {
  const read = jest.spyOn(repository, "readBase").mockResolvedValue({
    files: [{ path: "a.ts", text: block }, { path: "b.ts", text: block }], skipped: [],
  });
  try {
    const queue = new LeadQueue({ ...scope, base: "fixed" }, { paths: [], changedFiles: ["b.ts"] }, []);
    await queue.initialize(root);
    expect(queue.focus("quality").hints).toMatchObject({ findings: [] });
    await write("b.ts", block + "\n// @ts-ignore");
    await queue.refresh(root, ["b.ts"]);
    expect(queue.focus("quality").hints).toMatchObject({ findings: [{ rule: "suppression" }] });
    await write("b.ts", block);
    await queue.refresh(root, ["b.ts"]);
    expect(queue.focus("quality").hints).toMatchObject({ findings: [] });
    expect(read).toHaveBeenCalledTimes(1);
  } finally {
    read.mockRestore();
  }
});

it("keeps the queue bounded when even a sample exceeds scan limits and propagates unrelated errors", async () => {
  const read = jest.spyOn(repository, "readCurrent").mockRejectedValue(new ScanLimitError());
  try {
    const queue = new LeadQueue(scope, { paths: [] }, []);
    await queue.initialize(root);
    expect(read).toHaveBeenCalledTimes(2);
    expect(queue.focus("quality").hints).toMatchObject({ limited: true, findings: [] });
    await queue.refresh(root, ["b.ts"]);
    expect(queue.summary("quality")).toContain("scan limited");
    read.mockRejectedValue(new Error("permission denied"));
    await expect(queue.initialize(root)).rejects.toThrow("permission denied");
  } finally {
    read.mockRestore();
  }
});
