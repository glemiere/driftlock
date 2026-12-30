import type { Candidate } from "../git/candidate";
import { git } from "../git/git-cli";
import { runQualityCommand, summarizeQualityFailure } from "../quality/quality-gate";
import { testFile } from "../scan/signals";
import type { QualityStageContext } from "../types/orchestrator.types";
import { redactDiagnostics } from "../utils/prompt";

function assertionFailed(output: string) {
  // Source excerpts in a stack trace may themselves contain "assert" or
  // "expect". Require a diagnostic, and reject known setup failures first.
  const broken = /\b(?:Syntax\s*Error|ReferenceError|TypeError|ModuleNotFoundError|ImportError)\b|cannot find (module|package)|command not found|failed to start|no tests found|timed out/i;
  const compileError = /\berror(?:\s+|\[)[a-z]+\d+\b|\b(?:build|compilation) failed\b/i;
  if (broken.test(output) || compileError.test(output)) return false;
  return /\b(?:assertionerror|assertion failed|comparisonfailure|expected\s*:)|\bexpected\b.{1,200}\b(?:got|but|received)\b|^E\s+assert\s/im.test(output);
}

// Use the same trusted test command on the clean baseline, with just the
// regression test, and after the fix. A syntax error or missing dependency
// cannot stand in for a reproduced behavioral failure.
export class Reproduction {
  private testTree?: string;
  failure?: string;
  constructor(readonly path: string) { }

  allowed(paths: readonly string[]) {
    return this.testTree ? paths.filter(p => !testFile(p)) : [this.path];
  }

  async check(context: QualityStageContext, candidate: Candidate, first: boolean) {
    if (!first) {
      if (!this.testTree || !candidate.files.some(file => !testFile(file))) {
        throw new Error("No implementation change after the regression test.");
      }
      const diff = await git(context.cwd, ["--literal-pathspecs", "diff", "--no-ext-diff", "--name-only", "-z",
        this.testTree, candidate.tree, "--", this.path]);
      if (diff) throw new Error("The validated regression test changed during the fix.");
      return;
    }
    if (candidate.files.length !== 1 || candidate.files[0] !== this.path || !/^\+[^+]/m.test(candidate.diff)) {
      throw new Error("Reproduction must add a failing test without changing production code.");
    }
    const { test, timeoutMs } = context.config.qualityGate;
    if (!test.enabled) throw new Error("Enable the project test command for hardening.");
    const result = await runQualityCommand(test.run, context.cwd, undefined, undefined, timeoutMs);
    await context.verifyCandidate?.();
    if (result.ok) throw new Error("The new test passed before the fix. The failure was not reproduced.");
    const output = result.stderr + "\n" + result.stdout;
    if (result.timedOut || result.code !== 1 || !assertionFailed(output)) {
      throw new Error("Test command failed without a clear behavioral assertion failure. Check the harness.");
    }
    this.failure = redactDiagnostics(summarizeQualityFailure("test", result));
    this.testTree = candidate.tree;
  }
}
