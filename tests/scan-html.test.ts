import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";
import { renderScanHtml } from "../src/cli/commands/scan-html";
import type { ScanReport } from "../src/core/scan/scan";

const report: ScanReport = {
  version: 1, head: "abcdef0", base: "2345678", paths: ["src"],
  filesScanned: 25, skipped: [], skippedInBase: [], existing: 3, grew: 1,
  hotspots: [{ path: "src/0.ts", commits: 4, findings: 1 }],
  findings: Array.from({ length: 21 }, (_, i) => ({
    path: `src/${i}.ts`, rule: "duplicate-block", severity: "medium", id: `issue-${i}`,
    related: { path: "lib/a.ts", line: 5 }, line: 12, message: "Repeated code", fingerprint: String(i),
  })),
  resolved: [{
    path: "src/old.ts", rule: "suppression", severity: "low",
    line: 3, message: "Check skipped", fingerprint: "old",
  }],
};

function scripts(html: string) {
  const tags = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)];
  expect(tags).toHaveLength(2);
  return { json: tags[0][1], script: tags[1][1] };
}

it("keeps hostile repository data inert and allows only the embedded script", () => {
  const path = '</ScRiPt><img src=x onerror="alert(1)"><script>';
  const input = {
    ...report, paths: [path], skipped: [path],
    findings: [{ ...report.findings[0], path, message: path, related: { path, line: 3 } }],
  };
  const html = renderScanHtml(input);
  const { json, script } = scripts(html);
  expect(JSON.parse(json)).toEqual(input);
  expect(html).not.toMatch(/<img|innerHTML|document\.write|<script\s+src/i);
  const hash = createHash("sha256").update(script).digest("base64");
  expect(html).toContain(`default-src 'none'; script-src 'sha256-${hash}'`);
});

it("runs offline, limits mounted rows, filters, and copies the visible review brief", () => {
  const html = renderScanHtml(report);
  const { json, script } = scripts(html);
  // Exercise the actual serialized script with a small DOM surface, without
  // installing a browser or depending on host clipboard access.
  const nodes = new Map<string, ElementStub>();
  class ElementStub {
    id = "";
    textContent = "";
    value = "";
    children: (ElementStub | string)[] = [];
    style = {};
    onclick = () => {};
    oninput = () => {};
    add() {}
    setAttribute() {}
    scrollIntoView() {}
    append(...children: (ElementStub | string)[]) {
      this.children.push(...children);
      for (const child of children) {
        if (typeof child !== "string" && child.id) nodes.set(child.id, child);
      }
    }
    replaceChildren(...children: ElementStub[]) { this.children = children; }
  }
  for (const [, id] of html.matchAll(/ id="([^"]+)"/g)) nodes.set(id, new ElementStub());
  const get = (id: string) => nodes.get(id)!;
  get("scan").textContent = json;
  const writeText = jest.fn();
  runInNewContext(script, {
    document: { getElementById: get, createElement: () => new ElementStub() },
    Option: ElementStub, navigator: { clipboard: { writeText } },
    window: { clearTimeout() {}, setTimeout() {} },
  });
  expect(get("headline").textContent).toBe("21 new or growing findings");
  expect(get("scope").textContent).toContain("20 new  ·  1 grew");
  expect(get("findings").children).toHaveLength(20);
  get("next").onclick();
  expect(get("findings").children).toHaveLength(1);
  get("brief").onclick();
  expect(writeText.mock.calls[0][0]).toContain("src/20.ts");
  expect(writeText.mock.calls[0][0]).not.toContain("src/19.ts");
  get("search").value = "issue-14";
  get("search").oninput();
  expect(get("findings").children).toHaveLength(1);
  const row = get("findings").children[0] as ElementStub;
  (row.children[3] as ElementStub).onclick();
  expect(writeText.mock.calls[1][0]).toBe("issue-14");
  get("search").value = "no match";
  get("search").oninput();
  expect(get("range").textContent).toBe("0 findings");
  get("resolved").onclick();
  expect(get("headline").textContent).toBe("1 resolved finding");
  get("medium").onclick();
  expect(get("range").textContent).toBe("0 findings");
  get("clear").onclick();
  expect(get("range").textContent).toContain("1 finding");
});
