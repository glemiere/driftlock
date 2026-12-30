import path from "path";
import { promises as fs } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { progress } from "../utils/progress";
import { redactDiagnostics } from "../utils/prompt";
import { runQualityCommand, summarizeQualityFailure } from "./quality-gate";
import type {
  QualityStage,
  QualityStageContext,
  QualityStageName,
  StepQualityGateResult,
} from "../types/orchestrator.types";
import type { CommandResult } from "../utils/run-commands";

const PRETTIER_LINT_REGEX = /prettier\/prettier/i;

export function createTestFailureCondenser(
  artifactsDirectory: string
): (stdout: string, stderr: string) => Promise<string | undefined> {
  return async (stdout: string, stderr: string): Promise<string | undefined> => {
    try {
      stdout = redactDiagnostics(stdout);
      stderr = redactDiagnostics(stderr);
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const nonce = Math.random().toString(16).slice(2);
      const base = `test-${stamp}-${nonce}`;

      const stdoutPath = path.join(artifactsDirectory, `${base}-stdout.log`);
      const stderrPath = path.join(artifactsDirectory, `${base}-stderr.log`);

      await fs.mkdir(artifactsDirectory, { recursive: true });
      await fs.writeFile(stdoutPath, stdout || "", "utf8");
      await fs.writeFile(stderrPath, stderr || "", "utf8");

      const highlights = extractFailureHighlights(stdout, stderr);

      return [
        "Test failure logs captured (untrusted). Prefer targeted searches (e.g. lines starting with `FAIL` or `●`).",
        `<untrusted_log trust="untrusted" stream="stdout" path="${escapeXmlAttribute(
          stdoutPath
        )}" bytes="${Buffer.byteLength(stdout)}" />`,
        `<untrusted_log trust="untrusted" stream="stderr" path="${escapeXmlAttribute(
          stderrPath
        )}" bytes="${Buffer.byteLength(stderr)}" />`,
        highlights.length > 0 ? `Highlights:\n${highlights.map((l) => `- ${l}`).join("\n")}` : "",
      ]
        .filter(Boolean)
        .join("\n");
    } catch {
      return undefined;
    }
  };
}

function escapeXmlAttribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function extractFailureHighlights(stdout: string, stderr: string): string[] {
  const combined = stripVTControlCharacters(`${stdout || ""}\n${stderr || ""}`);
  const lines = combined.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const patterns: RegExp[] = [/^fail\s+/i, /^●\s+/, /\b(assertionerror|expect\(|received:|expected:)/i];
  const clip = (line: string) => line.length > 240 ? `${line.slice(0, 237)}...` : line;

  const hits: string[] = [];
  const seen = new Set<string>();

  for (const line of lines) {
    if (hits.length >= 20) break;
    if (!patterns.some((pattern) => pattern.test(line))) continue;
    const clipped = clip(line);
    if (seen.has(clipped)) continue;
    seen.add(clipped);
    hits.push(clipped);
  }

  // Keep a human-readable reason even if the runner failed before executing tests.
  return hits.length ? hits : lines.slice(-5).map(clip);
}

function isPrettierLintFailure(result: CommandResult): boolean {
  const stdout = result.stdout || "";
  const stderr = result.stderr || "";
  return PRETTIER_LINT_REGEX.test(stdout) || PRETTIER_LINT_REGEX.test(stderr);
}

function shellEscape(value: string): string {
  const file = value.startsWith("-") ? `./${value}` : value;
  if (process.platform === "win32") return `"${file}"`;
  const escaped = file.replace(/'/g, "'\"'\"'");
  return `'${escaped}'`;
}

function buildLintAutoFixCommand(template: string, files: string[]): string | null {
  const uniqueFiles = Array.from(new Set(files.filter(Boolean)));
  if (uniqueFiles.length === 0) return null;
  if (process.platform === "win32" && uniqueFiles.some((file) => /["%!\r\n]/.test(file))) {
    return null;
  }
  const escaped = uniqueFiles.map(shellEscape).join(" ");
  if (!escaped) return null;
  if (template.includes("{files}")) {
    return template.replace("{files}", () => escaped);
  }
  return `${template} ${escaped}`;
}

export function createQualityStages(context: QualityStageContext): QualityStage[] {
  const gate = context.config.qualityGate;
  const run = async (name: QualityStageName, cmd = gate[name].run) => {
    const log = (stream: "stdout" | "stderr", chunk: string) => {
      for (const line of stripVTControlCharacters(chunk).split(/\r?\n/)) {
        if (line) progress.detail(`[${name}] ${stream}: ${line}`);
      }
    };
    const result = await runQualityCommand(
      cmd,
      context.cwd,
      (chunk) => log("stdout", chunk),
      (chunk) => log("stderr", chunk),
      gate.timeoutMs
    );
    await context.verifyCandidate?.();
    return result;
  };

  const summarizeStage = (
    stageName: QualityStageName
  ): ((result: CommandResult) => Promise<string>) => {
    return async (result: CommandResult) =>
      summarizeQualityFailure(stageName, result) || "unknown failure";
  };

  const touchedFiles = Array.from(
    new Set((context.touchedFiles ?? []).filter(Boolean))
  );
  const maybeAutoFixLint = async (
    result: CommandResult
  ): Promise<CommandResult | null> => {
    if (!gate.lintAutoFix || context.verifyCandidate) return null;
    if (!isPrettierLintFailure(result)) return null;
    const cmd = buildLintAutoFixCommand(gate.lintAutoFix, touchedFiles);
    if (!cmd) return null;

    progress.log(
      `[lint] attempting auto-fix for prettier/prettier on ${touchedFiles.length} file(s).`,
      "warn"
    );
    const fixResult = await run("lint", cmd);
    if (!fixResult.ok) {
      progress.log("[lint] auto-fix command failed.", "warn");
      return fixResult;
    }

    return run("lint");
  };

  if (context.targeted && gate.step) {
    return [{
      name: "test", enabled: true, run: () => run("test", gate.step),
      buildFailureDetail: result => buildTestFailureDetail(result, context.onCondenseTestFailure),
    }];
  }
  return [
    {
      name: "build",
      enabled: gate.build.enabled,
      run: () => run("build"),
      buildFailureDetail: summarizeStage("build"),
    },
    {
      name: "lint",
      enabled: gate.lint.enabled,
      run: () => run("lint"),
      buildFailureDetail: summarizeStage("lint"),
      retryOnFailure: maybeAutoFixLint,
    },
    {
      name: "test",
      enabled: gate.test.enabled,
      run: () => run("test"),
      buildFailureDetail: async (result: CommandResult) =>
        buildTestFailureDetail(result, context.onCondenseTestFailure),
    },
  ];
}

export async function runQualityStages(
  auditorName: string,
  stages: QualityStage[]
): Promise<StepQualityGateResult> {
  for (const stage of stages) {
    if (!stage.enabled) continue;

    let result = await stage.run();
    if (result.ok) continue;

    if (!result.timedOut && stage.retryOnFailure) {
      const retried = await stage.retryOnFailure(result);
      if (retried) {
        result = retried;
        if (result.ok) {
          continue;
        }
      }
    }

    const detail = await stage.buildFailureDetail(result);
    const additionalContext = formatQualityGateFailure(stage.name, redactDiagnostics(detail));
    progress.log(`[${auditorName}] ${additionalContext}`, "warn");
    const log = result.stderr + "\n" + result.stdout;
    const transient = !!result.timedOut || /\b(EAGAIN|ECONNRESET|ETIMEDOUT|EAI_AGAIN)\b/.test(log);
    const infrastructure = transient || [126, 127].includes(result.code) ||
      /failed to start (?:plugin )?worker|test runner failed to start|\b(?:ENOSPC|EMFILE|ENFILE|ENOMEM)\b/i.test(log);
    return { passed: false, additionalContext, transient, infrastructure };
  }

  return { passed: true };
}

export async function buildTestFailureDetail(
  result: CommandResult,
  onCondenseTestFailure?: (stdout: string, stderr: string) => Promise<string | undefined>
): Promise<string> {
  if (result.timedOut) return summarizeQualityFailure("test", result);
  const condensed = await maybeCondenseTestFailure(
    onCondenseTestFailure,
    result.stdout,
    result.stderr
  );
  if (condensed) {
    return `stage=test code=${result.code}\n${condensed}`;
  }

  const baseSummary = summarizeQualityFailure("test", result) || "unknown failure";
  return baseSummary;
}

export function formatQualityGateFailure(stageName: QualityStageName, detail: string): string {
  return `Quality gate failed at ${stageName}: ${detail}`;
}

export async function maybeCondenseTestFailure(
  condense:
    | ((stdout: string, stderr: string) => Promise<string | undefined>)
    | undefined,
  stdout: string = "",
  stderr: string = ""
): Promise<string | undefined> {
  if (!condense) return undefined;
  try {
    return await condense(stdout, stderr);
  } catch {
    return undefined;
  }
}

export async function runStepQualityGate(args: QualityStageContext & {
  auditorName: string;
  stepLabel: string;
  maxAttempts?: number;
}): Promise<StepQualityGateResult> {
  const { auditorName, stepLabel, config, cwd, onCondenseTestFailure, touchedFiles } = args;

  progress.log(`[${auditorName}] quality gate for ${stepLabel}`, "accent");
  const stages = createQualityStages({ config, cwd, onCondenseTestFailure, touchedFiles,
    verifyCandidate: args.verifyCandidate, targeted: args.targeted });
  const configuredMaxAttempts =
    typeof args.maxAttempts === "number" ? args.maxAttempts : config.maxValidationRetries;
  const maxAttempts = Math.max(configuredMaxAttempts || 1, 1);

  for (let attempt = 1; ; attempt += 1) {
    progress.log(
      `[${auditorName}] quality gate attempt ${attempt}/${maxAttempts} for ${stepLabel}`
    );

    const gateResult = await runQualityStages(auditorName, stages);
    if (gateResult.passed) {
      progress.log(`[${auditorName}] quality gate passed for ${stepLabel}.`, "success");
      return { passed: true };
    }

    if (!gateResult.transient || attempt >= maxAttempts) return gateResult;
    progress.log(`[${auditorName}] transient check failure, retrying.`, "warn");
  }
}

// Only run a configured fixer before the candidate is captured for review.
export async function normalizeLint(args: QualityStageContext, files: string[]): Promise<void> {
  const lint = createQualityStages({ config: args.config, cwd: args.cwd, touchedFiles: files })
    .find(stage => stage.name === "lint" && stage.enabled);
  if (!lint) return;
  const result = await lint.run();
  if (!result.ok && !result.timedOut) await lint.retryOnFailure?.(result);
}
