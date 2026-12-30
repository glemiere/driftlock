import { clean } from "./contracts";
import { buildPlan } from "../src/core/plan/build-plan";
import { asset, fakeCodex } from "./codex-fixture";
import schema from "../assets/schemas/plan.schema.json";

it("uses read-only planning and inherits the Codex model when set to auto", async () => {
  const answer = clean("README.md");
  const sdk = fakeCodex(answer);
  const { plan, thread } = await buildPlan({
    auditorName: "documentation",
    auditorPath: asset("auditors/documentation.md"),
    planFormatter: "Format",
    planSchema: schema,
    model: "auto",
    workingDirectory: process.cwd(),
  });
  expect(plan).toEqual(answer);
  expect(thread).toBeTruthy();
  expect(sdk.runStreamed).toHaveBeenCalledTimes(1);
  expect(sdk.startThread).toHaveBeenCalledWith(expect.objectContaining({
    sandboxMode: "read-only", model: undefined, approvalPolicy: "never", networkAccessEnabled: false,
  }));
});
