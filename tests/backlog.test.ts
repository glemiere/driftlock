import { promises as fs } from "node:fs";
import { jest } from "@jest/globals";
import { projectFixture } from "./project-fixture";
import { runBacklogCommand, runHealthCommand, runLearnCommand } from "../src/cli/commands/maintenance";
import { prepareFocus } from "../src/cli/commands/review";
import { recordRun } from "../src/core/maintenance/record-run";
import { resolveScope } from "../src/core/scan/repository";
import { scan } from "../src/core/scan/scan";
import { createAuditResult } from "../src/core/orchestrator";
import { TurnBudget } from "../src/core/utils/codex-turn";

jest.setTimeout(60000);
const files = { "app.py": "# noqa\nuse(secret_fixture_value)\n", "flag.py": "flag = False\n" };
let repo: Awaited<ReturnType<typeof projectFixture>>;
const json = { format: "json" as const };
const output = jest.fn();
const last = () => JSON.parse(String(output.mock.calls[output.mock.calls.length - 1][0]));
const list = async () => {
  await runBacklogCommand({ ...json, status: "all", limit: 100 });
  return last();
};
beforeEach(async () => {
  repo = await projectFixture(files);
  jest.spyOn(console, "log").mockImplementation(output);
});
afterEach(async () => {
  await repo.dispose();
  jest.restoreAllMocks();
});

it("keeps read-only reports clean and expires exceptions and canonical files as evidence changes", async () => {
  const issue = (await list()).issues[0];
  expect(issue).toMatchObject({ rule: "suppression", status: "open", vertical: "verification", confidence: "high", risk: "low", observations: 0 });
  await runHealthCommand(json);
  expect(last().before).toBeNull();
  await expect(fs.stat(".git/driftlock")).rejects.toMatchObject({ code: "ENOENT" });
  await expect(runLearnCommand({ ...json, accept: issue.id })).rejects.toThrow(/reason/);
  await runLearnCommand({ ...json, accept: issue.id, reason: "Required by upstream declarations" });
  await runLearnCommand({ ...json, prefer: "flag.py", reason: "Central flag definitions" });
  const accepted = await list();
  expect(accepted.issues).toMatchObject([{ id: issue.id, status: "accepted", observations: 1 }]);
  expect(accepted.preferred).toEqual([{ path: "flag.py", reason: "Central flag definitions" }]);
  const { focus } = await prepareFocus({ exclude: [] });
  expect(focus.hints).toMatchObject({ findings: [], acceptedExceptions: [{ path: "app.py" }], preferredImplementations: accepted.preferred });
  const entries = await fs.readdir(".git/driftlock/observations");
  for (const name of entries) {
    const file = ".git/driftlock/observations/" + name;
    expect((await fs.stat(file)).mode & 0o077).toBe(0);
    expect(await fs.readFile(file, "utf8")).not.toContain("secret_fixture_value");
  }
  await runLearnCommand({ ...json, reopen: issue.id });
  expect((await list()).issues[0].status).toBe("open");
  await runLearnCommand({ ...json, accept: issue.id, reason: "Still valid" });
  await repo.write({ "app.py": "\n" + files["app.py"], "flag.py": "flag = True" });
  const dirty = await list();
  expect(dirty.issues[0]).toMatchObject({ id: issue.id, status: "open" });
  expect(dirty.preferred).toEqual([]);
  await expect(runLearnCommand(json)).rejects.toThrow(/not clean/);
  expect(await repo.run("diff", "--cached")).toBe("");
});

it("separates branch history and profile, reports recurring findings and accounts for retained fixes", async () => {
  const scope = await resolveScope(repo.root, { exclude: [] });
  const budget = new TurnBudget(10);
  const result = createAuditResult();
  await repo.run("switch", "-c", "fix");
  const commit = await repo.commit({ "app.py": "use(typed_value)\n" });
  result.committedPlans.push({ commit, auditorName: "quality", commitMessage: "fix", actions: [], planName: "plan" });
  await recordRun(repo.root, scope, [], result, budget);
  await runHealthCommand(json);
  expect(last()).toMatchObject({ base: repo.head, before: { findings: 1 }, current: { findings: 0 }, impact: { runs: 1, retained: 1, regressed: 0 } });
  expect((await list()).issues[0].status).toBe("resolved");
  await runHealthCommand({ ...json, path: ["app.py"] });
  expect(last().observations).toBe(0);
  await repo.run("switch", "main");
  await runHealthCommand(json);
  expect(last()).toMatchObject({ observations: 1, open: 1, recurring: [], impact: { runs: 0 } });
  await repo.run("merge", "--ff-only", "fix");
  await repo.commit(files);
  await runHealthCommand(json);
  expect(last()).toMatchObject({
    base: commit, recurring: [{ rule: "suppression", times: 1 }],
    impact: { retained: 0, regressed: 1, files: { reverted: [{ path: "app.py", commit }] } },
  });
  const { focus } = await prepareFocus({ exclude: [] });
  expect(focus.hints).toMatchObject({ restoredAfterCleanup: [{ path: "app.py", commit }] });
  await runLearnCommand(json);
  expect((await list()).issues[0]).toMatchObject({ status: "recurring", recurrences: 1, observations: 2 });
  expect(await repo.run("status", "--porcelain")).toBe("");
});

it("does not follow symlinks in Git metadata or allow a high priority exception", async () => {
  await repo.commit({ "merge.yml": "<<<<<<< ours\nA\n=======\nB\n>>>>>>> theirs\n" });
  const first = (await list()).issues[0];
  expect(first.rule).toBe("merge-conflict");
  await expect(runLearnCommand({ ...json, accept: first.id, reason: "later" })).rejects.toThrow(/High-severity/);
  await fs.symlink(repo.dir, ".git/driftlock", "dir");
  await expect(runLearnCommand(json)).rejects.toThrow(/Unsafe Driftlock directory/);
  await expect(fs.stat(repo.dir + "/observations")).rejects.toMatchObject({ code: "ENOENT" });
});

it("uses actual small commits for change coupling and reports growth separately from new issues", async () => {
  const pair = (n: number) => ({ "app.py": files["app.py"] + "# " + n, "flag.py": "flag = " + n });
  await repo.commit(pair(2));
  await repo.commit(pair(3));
  await runHealthCommand({ ...json, since: repo.head });
  expect(last()).toMatchObject({
    cochanges: [{ path: "app.py", related: "flag.py", commits: 3 }], change: { introduced: 0, grew: 0, resolved: 0 },
  });
});

it("uses a PR copy ID after landing and rechecks exception evidence on both sides", async () => {
  const block = Array.from({ length: 12 }, (_, i) => `register("call${i}", services[${i}]);`).join("\n");
  const since = await repo.commit({ "original.ts": block });
  await repo.commit({ "a-copy.ts": block });
  const options = { exclude: [], since };
  const diff = await scan(repo.root, options);
  const { id, path, related } = diff.report.findings[0];
  expect([path, related?.path]).toEqual(["a-copy.ts", "original.ts"]);
  expect((await list()).issues).toContainEqual(expect.objectContaining({ id, rule: "duplicate-block" }));
  const selected = await prepareFocus({ exclude: [], workflow: "clean", issue: id });
  expect(selected.focus.hints).toMatchObject({ findings: [expect.objectContaining({ id }), expect.anything()] });
  await runLearnCommand({ ...json, accept: id, reason: "Separate service lifecycles" });
  await runBacklogCommand({ ...json, limit: 1, issue: id });
  expect(last()).toMatchObject({ total: 1, issues: [{ id, status: "accepted", vertical: "consolidation" }] });
  await expect(runBacklogCommand({ ...json, limit: 1, issue: "unknown" })).rejects.toThrow(/Unknown issue/);
  expect((await prepareFocus(options)).focus.targets).toHaveLength(0);
  await repo.write({ "original.ts": block + "\n// role changed" });
  expect((await prepareFocus(options)).focus.targets).toContainEqual(expect.objectContaining({ id }));
});
