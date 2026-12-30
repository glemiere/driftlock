import { describe, expect, it } from "@jest/globals";
import { validateAgainstSchema } from "../src/utils/schema-validator";

const simpleSchema = {
  type: "object",
  properties: {
    name: { type: "string" },
    enabled: { type: "boolean" },
  },
  required: ["name"],
  additionalProperties: false,
};

describe("schema-validator", () => {
  it("distinguishes nullable strings from arbitrary JSON", () => {
    const schema = { oneOf: [{ type: "string" }, { type: "null" }] };
    for (const value of ["lint --fix", null]) validateAgainstSchema(value, schema);
    for (const value of [true, 0, {}]) expect(() => validateAgainstSchema(value, schema)).toThrow(/oneOf/);
  });

  it("rejects reserved properties even in free-form dictionaries", () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      expect(() => validateAgainstSchema({ [key]: {} }, { type: "object" })).toThrow(/reserved key/);
    }
  });

  it("rejects timeout values that would overflow the Node timer", () => {
    const schema = { type: "integer", maximum: 2147483647 };
    validateAgainstSchema(2147483647, schema);
    expect(() => validateAgainstSchema(2147483648, schema)).toThrow(/maximum/);
  });

  it("passes valid object", () => {
    expect(() =>
      validateAgainstSchema(
        { name: "alpha", enabled: true },
        simpleSchema,
        { schemaName: "Simple" }
      )
    ).not.toThrow();
  });

  it("rejects missing required key", () => {
    expect(() =>
      validateAgainstSchema({ enabled: true }, simpleSchema, { schemaName: "Simple" })
    ).toThrow(/missing required key "name"/i);
  });

  it("rejects unknown key when additionalProperties is false", () => {
    expect(() =>
      validateAgainstSchema(
        { name: "alpha", extra: 1 },
        simpleSchema,
        { schemaName: "Simple" }
      )
    ).toThrow(/unknown key "extra"/i);
  });

  it("allows partial when allowPartial is true", () => {
    expect(() =>
      validateAgainstSchema({ enabled: false }, simpleSchema, {
        schemaName: "Simple",
        allowPartial: true,
      })
    ).not.toThrow();
  });

  it("enforces array item types", () => {
    const arraySchema = {
      type: "array",
      items: { type: "string" },
    };

    expect(() =>
      validateAgainstSchema(["a", "b"], arraySchema, { schemaName: "Array" })
    ).not.toThrow();

    expect(() =>
      validateAgainstSchema(["a", 2], arraySchema, { schemaName: "Array" })
    ).toThrow(/expected string/i);
  });

  it("handles $ref and patternProperties", () => {
    const schemaWithRef = {
      $defs: {
        auditor: {
          type: "object",
          properties: {
            enabled: { type: "boolean" },
            path: { type: "string" },
          },
          required: ["enabled", "path"],
          additionalProperties: false,
        },
      },
      type: "object",
      properties: {
        auditors: {
          type: "object",
          patternProperties: {
            ".*": { $ref: "#/$defs/auditor" },
          },
          additionalProperties: false,
        },
      },
      required: ["auditors"],
      additionalProperties: false,
    };

    expect(() =>
      validateAgainstSchema(
        { auditors: { security: { enabled: true, path: "./path" } } },
        schemaWithRef,
        { schemaName: "RefSchema" }
      )
    ).not.toThrow();

    expect(() =>
      validateAgainstSchema(
        { auditors: { security: { enabled: true } } },
        schemaWithRef,
        { schemaName: "RefSchema" }
      )
    ).toThrow(/missing required key "path"/i);
  });
});
