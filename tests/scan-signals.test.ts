import { detectSignals, isSourceFile } from "../src/core/scan/signals";

function scan(text: string) {
  return detectSignals([{ path: "src/app.ts", text }]);
}

function block(length: number): string {
  return Array.from({ length }, (_, i) => `record.add("field${i}", value${i});`).join("\n");
}

describe("source filters", () => {
  it("recognizes source paths and avoids typical generated or vendored files", () => {
    const paths = [
      "source.tsx", "src/main.py", "lib.go", "Foo.JAVA", "app/main.rs", "db/init.sql",
      "source.js.map", "node_modules/a/b.js", "src/vendor/lib.php", "node_modules.tsx.min.js",
      "test.generated.ts", "api.pb.go", "pkg\\dist\\file.js", "yarn.lock", "file.json",
    ];
    expect(paths.filter(isSourceFile)).toEqual(paths.slice(0, 6));
  });
});

describe("drift signals", () => {
  it("uses the same text evidence across source languages, including incomplete files", () => {
    const paths = ["main.py", "lib.rs", "server.go", "index.js", "service.ts"];
    const conflict = "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> main";
    const files = paths.map(path => ({ path, text: "(\n" + conflict + "\n" + block(12) }));
    const signals = detectSignals(files);
    expect(signals.filter(item => item.rule === "merge-conflict").map(item => item.path)).toEqual(paths);
    expect(signals.filter(item => item.rule === "duplicate-block").map(item => item.path)).toEqual(paths.slice(1));
    expect(signals).toHaveLength(2 * paths.length - 1);
  });

  it("identifies complete conflicts with original line numbers, including diff3", () => {
    const text = [
      "=========", "<<<<<<< HEAD", "ours", "||||||| base", "base", "=======", "theirs",
      ">>>>>>> feature", "<<<<<<< other", "=======", ">>>>>>> main",
    ].join("\r\n");
    expect(scan(text)).toMatchObject([
      { rule: "merge-conflict", line: 2, severity: "high" },
      { rule: "merge-conflict", line: 9, severity: "high" },
    ]);
    expect(scan(text)[0].fingerprint).toBe(scan("\n" + text.replace(/\r/g, ""))[0].fingerprint);
    expect(scan("<<<<<<< comment\n>>>>>>> end\n=======")).toEqual([]);
  });

  it("flags bypasses while leaving quoted examples and scoped lint exceptions alone", () => {
    const flags = [
      "// @ts-ignore intentional", "/* @ts-nocheck */", "/* eslint-disable */",
      "// eslint-disable-next-line -- legacy", "save(); // eslint-disable-line",
      "save() //nolint", "save() # type: ignore", "# noqa", "# pyright: ignore",
    ];
    const exceptions = [
      "// @ts-expect-error tests invalid input", "// eslint-disable-next-line no-console",
      "/* eslint-disable no-console */", "//nolint:errcheck", "# noqa: S101",
      "const docs = '// @ts-ignore';", "const example = ' # type: ignore';",
    ];
    const signals = scan([...flags, ...exceptions].join("\n"));
    expect(signals).toMatchObject(flags.map((_, i) => ({
      rule: "suppression", severity: "medium", line: i + 1,
    })));
    expect(scan("// @ts-ignore intentional\nrun();")[0].fingerprint)
      .toEqual(scan("\n\n  // @ts-ignore\n  run();")[0].fingerprint);
    expect(scan("// @ts-ignore\nrun();")[0].fingerprint)
      .not.toEqual(scan("// @ts-ignore\nchanged();")[0].fingerprint);
  });

  it("reports one large file only after 500 nonblank lines", () => {
    expect(scan("run();\n\n".repeat(500))).toEqual([]);
    expect(scan("run();\n".repeat(501))).toMatchObject([
      { rule: "large-file", severity: "low", line: 1, message: expect.stringContaining("501") },
    ]);
  });

  it("fails explicitly instead of returning a misleading partial report on pathological input", () => {
    expect(() => scan("# noqa\n".repeat(50_001))).toThrow(/--path/);
  });
});

describe("duplicate blocks", () => {
  it("preserves distinct issue IDs when a diff indexes unchanged copies first", () => {
    const files = ["a.ts", "b.ts", "original.ts"].map(path => ({ path, text: block(12) }));
    const ids = (order: number[]) => detectSignals(order.map(i => files[i])).map(item => item.id).sort();
    const known = ids([0, 1, 2]);
    expect(new Set(known).size).toBe(2);
    expect(ids([2, 0, 1])).toEqual(known);
    expect(ids([1, 2, 0])).toEqual(known);
  });

  it("coalesces long matches and preserves actual line numbers across indentation and comments", () => {
    const source = block(25);
    const copy = source.split("\n").map((line) => `    ${line}\r\n\r\n// reason`).join("\n");
    const signals = detectSignals([
      { path: "a.ts", text: "\n" + source },
      { path: "b.ts", text: "\n// header\n" + copy },
    ]);
    expect(signals).toMatchObject([{
      rule: "duplicate-block", severity: "medium", path: "b.ts", line: 3,
      related: { path: "a.ts", line: 2 },
    }]);
    const local = scan(source + "\n\n" + source);
    expect(local).toMatchObject([{
      line: 27, related: { path: "src/app.ts", line: 1 }, fingerprint: signals[0].fingerprint,
    }]);
  });

  it("skips self-overlaps, boilerplate, imports and short blocks", () => {
    expect(scan(block(9) + "\n" + block(9))).toEqual([]);
    expect(scan(block(5) + "\n" + block(5) + "\n" + block(5))).toEqual([]);
    expect(scan("one();\ntwo();\nthree();\nfour();\nfive();\n".repeat(4))).toEqual([]);
    expect(scan("repeatedCallThatIsVeryLong();\n".repeat(100))).toEqual([]);
    const imports = Array.from({ length: 12 }, (_, i) => `import util${i} from "util${i}";`).join("\n");
    expect(scan(imports + "\n" + imports)).toEqual([]);
  });

  it("emits one finding per repeated run, including exactly ten matching lines", () => {
    const source = block(10) + "\n";
    expect(scan(source.repeat(2))).toHaveLength(1);
    const repeated = scan(source.repeat(1_000));
    expect(repeated.filter(({ rule }) => rule === "duplicate-block")).toHaveLength(1);
  });
});
