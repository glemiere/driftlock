import { stripVTControlCharacters } from "node:util";
import { runCommand, type CommandResult } from "../utils/run-commands";

const DEFAULT_TAIL_CHARS = 4000;
const MAX_OUTPUT_CHARS = 256 * 1024;

export type QualityGateResult = {
  ok: boolean;
  attempts: number;
  lastStage?: "build" | "test" | "lint";
  stdout?: string;
  stderr?: string;
  code?: number;
  summary?: string;
};

type StageToggle = { enabled: boolean };

export function checkQualityGateDisabled(stages: {
  build: StageToggle;
  lint: StageToggle;
  test: StageToggle;
}): QualityGateResult | null {
  const allDisabled = !stages.build.enabled && !stages.lint.enabled && !stages.test.enabled;

  if (!allDisabled) return null;

  return {
    ok: true,
    attempts: 0,
    summary: "Validation disabled (build/lint/test all disabled).",
  };
}

function tail(text: string, maxChars = DEFAULT_TAIL_CHARS): string {
  if (!text) return "";
  if (text.length <= maxChars) return text;
  return text.slice(-maxChars);
}

function maybePrettyJson(text: string): string {
  const trimmed = text.trim();
  // Try to pretty-print if the whole payload is JSON or newline-delimited JSON.
  const asJsonBlock = (() => {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      return null;
    }
  })();
  if (asJsonBlock) return asJsonBlock;

  // Try to pretty-print newline-delimited JSON fragments.
  const lines = trimmed.split(/\r?\n/);
  const parsedLines = lines.map((line) => {
    try {
      return JSON.stringify(JSON.parse(line), null, 2);
    } catch {
      return line;
    }
  });
  return parsedLines.join("\n");
}

function summarizeStream(text: string): string {
  const plain = stripVTControlCharacters(text);
  // Avoid parsing and pretty-printing megabytes of line-delimited build logs.
  return tail(plain.length > DEFAULT_TAIL_CHARS ? plain : maybePrettyJson(plain));
}

function makeSummary(stage: QualityGateResult["lastStage"], result: CommandResult): string {
  const stdout = summarizeStream(result.stdout);
  const stderr = summarizeStream(result.stderr);
  const lines = [`stage=${stage}`, `code=${result.code}`];
  if (stdout) {
    lines.push("stdout:", stdout);
  }
  if (stderr) {
    lines.push("stderr:", stderr);
  }
  return lines.join("\n");
}

export async function runQualityCommand(
  cmd: string,
  cwd: string,
  onStdout?: (chunk: string) => void,
  onStderr?: (chunk: string) => void,
  timeoutMs = 20 * 60 * 1000
): Promise<CommandResult> {
  return runCommand(cmd, cwd, {
    env: { CI: process.env.CI ?? "true" },
    onStdout,
    onStderr,
    timeoutMs,
    maxOutputChars: MAX_OUTPUT_CHARS,
  });
}

export { runQualityCommand as runBuild, runQualityCommand as runTest, runQualityCommand as runLint };

export function summarizeQualityFailure(
  stage: QualityGateResult["lastStage"],
  result: CommandResult
): string {
  return makeSummary(stage, result);
}
