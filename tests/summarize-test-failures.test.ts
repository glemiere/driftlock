import { summarizeTestFailures } from "../src/core/quality/summarize-test-failures";
import { asset, fakeCodex } from "./codex-fixture";

it("returns the last valid TestFailureSummary from the stream", async () => {
  const answer = {
    summary: "2 tests failed",
    failingTests: ["Suite A › test 1"],
    failingFiles: ["apps/auth/test.spec.ts"],
    failureMessages: ["Expected 200, received 500"],
    rawSnippets: ["FAIL apps/auth/test.spec.ts"],
  };
  const sdk = fakeCodex(answer);
  const summary = await summarizeTestFailures({
    stdout: "raw stdout", stderr: "raw stderr", model: "test-model",
    workingDirectory: process.cwd(),
    formatterPath: asset("sanitazors/quality-tests.md"),
    schemaPath: asset("schemas/test-failure-summary.schema.json"),
  });
  expect(summary).toEqual(answer);
  expect(sdk.runStreamed).toHaveBeenCalledTimes(1);
});
