import path from "node:path";
import { progress, withProgress } from "../src/core/utils/progress";

it("loads the audit engine without the CLI or a compiler", () => {
  require("../src/core/orchestrator");
  const cli = path.resolve("src/cli") + path.sep;
  const loaded = Object.keys(require.cache);
  expect(loaded).toContain(require.resolve("../src/core/orchestrator"));
  expect(loaded.filter(name => name.startsWith(cli))).toEqual([]);
  expect(loaded).not.toContain(require.resolve("typescript"));
});

it("keeps simultaneous reporters and stop requests isolated", async () => {
  const run = (label: string, stopped: boolean) => {
    const lines: string[] = [];
    return withProgress({
      stopped: () => stopped, log: text => lines.push(text), detail: text => lines.push(text),
      start: () => ({ success() { }, failure() { } }),
    }, async () => {
      progress.log(label);
      await Promise.resolve();
      progress.detail(String(progress.stopped()));
      return lines;
    });
  };
  expect(await Promise.all([run("first", true), run("second", false)])).toEqual([["first", "true"], ["second", "false"]]);
  expect(progress.stopped()).toBe(false);
});
