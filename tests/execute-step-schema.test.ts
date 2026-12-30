import { changed } from "./contracts";
import schema from "../assets/schemas/execute-step.schema.json";
import { validateAgainstSchema } from "../src/utils/schema-validator";

const validate = (result: unknown) => validateAgainstSchema(result, schema, { schemaName: "Execute step" });

it.each(["changed", "already_satisfied", "blocked", "failed"])("accepts the explicit %s outcome", outcome => {
  expect(() => validate({ ...changed(), outcome, filesWritten: outcome === "changed" ? ["src/file.ts"] : [] })).not.toThrow();
});

it.each(["outcome", "mode", "summary", "filesWritten", "requiredPaths", "evidence"])("requires %s", key => {
  const data = { ...changed() } as Record<string, unknown>;
  delete data[key];
  expect(() => validate(data)).toThrow(/missing required key/i);
});

it.each([
  { success: false }, { patch: "fake" }, { filesWritten: [123] }, { requiredPaths: [true] },
  { mode: "wrong" }, { outcome: "noop" }, { summary: "" }, { evidence: [{}] },
])("rejects an invalid or contradictory executor report %#", override => {
  expect(() => validate({ ...changed(), ...override })).toThrow();
});
