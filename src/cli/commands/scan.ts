import { renderScanHtml } from "./scan-html";
import { loadConfig } from "../../core/config-loader";
import { scan, rank, type Severity, type ScanReport } from "../../core/scan/scan";

type ScanOptions = {
  since?: string;
  path?: string[];
  format: "json" | "text" | "sarif" | "html";
  failOn?: Severity;
  limit: number;
};

export function plain(text: string) {
  return text.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ");
}

function scanSummary(report: ScanReport) {
  const { base, findings, existing, resolved, skipped, skippedInBase, grew = 0 } = report;
  const lines = [
    `Driftlock  ·  ${report.filesScanned} source files${base ? "  ·  compared with " + base.slice(0, 10) : ""}`,
    base
      ? `${findings.length - grew} new  ·  ${grew} grew  ·  ${existing} existing  ·  ${resolved.length} resolved`
      : `${findings.length} findings`,
  ];
  if (skipped.length || skippedInBase.length) {
    lines.push(`Skipped ${skipped.length} current and ${skippedInBase.length} base files (large, binary, links or sparse). See --format json.`);
  }
  if (report.reduced?.length) lines.push(`${report.reduced.length} existing findings reduced in size.`);
  if (report.unobserved) lines.push(`${report.unobserved} old findings could not be rechecked.`);
  return lines;
}

export function formatScan(report: ScanReport, limit: number): string {
  const { findings, hotspots } = report;
  const lines = scanSummary(report);
  for (const item of findings.slice(0, limit)) {
    lines.push("", `${item.severity.toUpperCase()}  ${item.rule}  ${plain(item.path)}:${item.line}`,
      "  " + plain(item.message) + (item.id ? `  [${item.id}]` : ""));
    if (item.related) lines.push(`  ${item.rule === "duplicate-block" ? "Matches" : "Related"} ${plain(item.related.path)}:${item.related.line}`);
  }
  if (findings.length > limit) lines.push(`\n${findings.length - limit} more. Use --limit ${findings.length} or --format json.`);
  if (hotspots.length) {
    lines.push("", "Frequently changed files  ·  last 100 non-merge commits");
    for (const hot of hotspots.slice(0, 5)) {
      lines.push(`  ${String(hot.commits).padStart(3)} commits  ${String(hot.findings).padStart(3)} findings  ${plain(hot.path)}`);
    }
  }
  return lines.join("\n");
}

export function toSarif(report: ScanReport) {
  const location = (item: { path: string; line: number }) => ({
    physicalLocation: {
      artifactLocation: { uri: item.path.split("/").map(encodeURIComponent).join("/") },
      region: { startLine: item.line },
    },
  });
  return {
    version: "2.1.0",
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    runs: [{
      tool: { driver: { name: "Driftlock", rules: [...new Set(report.findings.map(f => f.rule))].map(id => ({ id })) } },
      results: report.findings.map(item => ({
        ruleId: item.rule,
        level: ({ high: "error", medium: "warning", low: "note" })[item.severity],
        message: { text: item.message },
        locations: [location(item)],
        relatedLocations: item.related ? [{ id: 1, ...location(item.related) }] : undefined,
        partialFingerprints: { "driftlock/v1": item.fingerprint },
      })),
    }],
  };
}

export async function runScanCommand(options: ScanOptions) {
  const { exclude } = await loadConfig({ mode: "scan" });
  const { report } = await scan(process.cwd(), { ...options, exclude });
  if (options.format === "text") console.log(formatScan(report, options.limit));
  else if (options.format === "html") console.log(renderScanHtml(report));
  else console.log(JSON.stringify(options.format === "sarif" ? toSarif(report) : report, null, 2));
  const threshold = options.failOn;
  if (threshold && report.findings.some(f => rank[f.severity] >= rank[threshold])) process.exitCode = 2;
}
