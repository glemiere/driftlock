import { analyze, compareAnalysis } from "../src/core/scan/analysis";
import { objectives } from "../src/core/maintenance/objectives";
import { summarizeObjectives, summarizeOutcome, verifyOutcomes } from "../src/core/maintenance/outcomes";
import { checkWorkflow } from "../src/core/maintenance/workflows";
import { loadConfig } from "../src/core/config-loader";
import { proposal } from "./contracts";

const source = (files: Record<string, string>, skipped: string[] = []) =>
  analyze({ files: Object.entries(files).map(([path, text]) => ({ path, text })), skipped });
const suppressed = "// @ts-ignore\nrun();\n";
const original = source({ "app.ts": suppressed });
const target = original.signals[0];
const goal = { kind: "resolve" as const, target };
const block = (n: number, start = 0) =>
  Array.from({ length: n }, (_, i) => `recordStore.add("field${i + start}", invoices[${i + start}]);`).join("\n");

it("distinguishes removal, an unchanged objective, a replacement bypass and missing coverage", () => {
  expect(verifyOutcomes(original, source({ "app.ts": "run();\n" }), [goal])).toMatchObject({
    resolved: 1, introduced: 0, objectives: [{ id: target.id, kind: "resolve" }],
  });
  expect(() => verifyOutcomes(original, original, [goal])).toThrow(/Unmet objective/);
  expect(() => verifyOutcomes(original, source({ "app.ts": suppressed + "// @ts-ignore\nnewCall();" }), []))
    .toThrow(/introduces suppression/);
  expect(() => verifyOutcomes(original, source({}, ["app.ts"]), [goal])).toThrow(/Unmet objective/);
  expect(() => verifyOutcomes(original, source({}), [goal], true)).toThrow(/Cannot verify/);
  expect(verifyOutcomes(original, source({}), [goal]).resolved).toBe(1);
});

it("pairs directives by their target across shifts and renames, including a prepended one", () => {
  const current = (text: string) => compareAnalysis(source({ "app.ts": text }), original);
  expect(current("\n\n" + suppressed).introduced).toHaveLength(0);
  expect(current("// @ts-ignore\nother();\n" + suppressed).introduced).toMatchObject([{ line: 1 }]);
  expect(current("run();\n// @ts-ignore\nother();").introduced).toHaveLength(1);
  const renamed = compareAnalysis(source({ "new.ts": suppressed }), original);
  expect(renamed.introduced).toHaveLength(0);
  expect(renamed.resolved).toHaveLength(0);
  expect(() => verifyOutcomes(original, source({ "new.ts": suppressed }), [goal])).toThrow(/Unmet/);
});

it("tracks clone spans through shortening, growth and a newly copied third instance", () => {
  const pair = (n: number, start?: number) => source({ "a.ts": block(100), "b.ts": block(n, start) });
  const before = pair(20);
  const smaller = pair(19, 1);
  const reduced = verifyOutcomes(before, smaller, [{ kind: "reduce", target: before.signals[0] }]);
  expect(reduced).toMatchObject({ reduced: 1, resolved: 0, introduced: 0, objectives: [{ from: 20, to: 19 }] });
  expect(summarizeObjectives(reduced)[0]).toContain("20 → 19");
  expect(summarizeOutcome(reduced)).toContain("-1 nonblank production lines");
  expect(() => verifyOutcomes(before, smaller, [{ kind: "resolve", target: before.signals[0] }])).toThrow(/Unmet/);
  const grown = compareAnalysis(pair(100), pair(10));
  expect(grown.introduced).toMatchObject([{ path: "b.ts", size: 100 }]);
  expect(grown.resolved).toHaveLength(0);
  const third = source({ "a.ts": block(100), "b.ts": block(20), "c.ts": block(20) });
  expect(compareAnalysis(third, before).introduced).toMatchObject([{ path: "c.ts" }]);
  expect(JSON.stringify(third.signals)).not.toContain("recordStore");
});

it("only allows cleanup without an issued objective for verified source reduction", async () => {
  const config = await loadConfig();
  const plan = proposal("app.ts", "Remove a redundant assignment");
  plan.plan[0].acceptance = ["check:test"];
  expect(() => checkWorkflow(plan, { paths: [], request: { workflow: "clean" }, targets: [target] }, config, []))
    .toThrow(/existing finding/);
  expect(() => checkWorkflow(plan, { paths: [], request: { workflow: "clean" }, targets: [] }, config, [])).not.toThrow();
  const cleanup = (after: ReturnType<typeof source>) => verifyOutcomes(original, after, [], false, "clean");
  expect(cleanup(source({ "app.ts": "run();" })).productionLineDelta).toBe(-1);
  expect(() => cleanup(source({ "app.ts": "// changed\nrun();" }))).toThrow(/reduce/);
  expect(() => cleanup(source({}, ["app.ts"]))).toThrow(/coverage/);
  expect(() => cleanup(source({ "app.ts": "run();", "test.js": "" }))).not.toThrow();
});

it("checks text configurations for conflicts without treating them as code", () => {
  const config = "<<<<<<< HEAD\nx: 1\n=======\nx: 2\n>>>>>>> main\n";
  const after = source({ "app.yml": config, "a.json": block(600), "b.json": block(600) });
  expect(after.signals).toMatchObject([{ rule: "merge-conflict", path: "app.yml" }]);
  expect(() => verifyOutcomes(original, after, [])).toThrow(/merge-conflict/);
});

it("binds goals to issued IDs, allowed paths, evidence and named checks", async () => {
  const config = await loadConfig();
  const plan = proposal("app.ts", "Remove suppression");
  const action = plan.plan[0];
  const validate = () => objectives(plan, { paths: [], targets: [target] }, config);
  action.acceptance = ["Resolve the underlying type mismatch", "check:test", "resolve:" + target.id];
  expect(validate()).toEqual([goal]);
  action.supportiveEvidence[0].startLine = 2;
  action.supportiveEvidence[0].endLine = 2;
  expect(validate).toThrow(/overlapping/);
  action.supportiveEvidence[0].startLine = 1;
  action.filesInvolved = ["other.ts"];
  expect(validate).toThrow(/permitted paths/);
  action.filesInvolved = ["app.ts"];
  action.acceptance = ["check:npm run test"];
  expect(validate).toThrow(/Unknown or disabled/);
  action.acceptance = ["resolve:unknown"];
  expect(validate).toThrow(/stale finding/);
  action.acceptance = ["reduce:" + target.id];
  expect(validate).toThrow(/no measurable size/);
});
