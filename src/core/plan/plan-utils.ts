import { constants, promises as fs } from "node:fs";
import path from "node:path";
import type { ParsedPlan } from "../types/orchestrator.types";
import { validateAgainstSchema } from "../../utils/schema-validator";
import planSchema from "../../../assets/schemas/plan.schema.json";
import { inspectWorktreeFile } from "../git/worktree-file";
import type { Signal } from "../scan/signals";
import type { Request } from "../maintenance/workflows";

export type Focus = {
  request?: Request;
  paths: string[];
  changedFiles?: string[];
  hints?: unknown;
  priorityLeads?: string[];
  targets?: Signal[];
  base?: string;
  deleted?: Map<string, number>;
};

export function checkPath(name: string, cwd: string, exclude: string[]) {
  const file = name.replace(/^\.\//, "");
  if (!file || path.isAbsolute(file) || /[\\\x00-\x1f]/.test(file) ||
    file.split("/").some(segment => ["", ".", "..", ".git"].includes(segment.toLowerCase()))) {
    throw new Error(`Expected an exact repository-relative file path: ${name}`);
  }
  const absolute = path.resolve(cwd, file);
  if (exclude.some(dir => absolute === dir || absolute.startsWith(dir + path.sep))) {
    throw new Error(`Plan touches excluded paths: ${file}`);
  }
  return file;
}

export function inFocus(file: string, focus?: Focus): boolean {
  return (!focus?.paths.length || focus.paths.some(p => p === "." || file === p || file.startsWith(p + "/"))) &&
    (!focus?.request?.milestone || focus.request.milestone.files.includes(file)) &&
    (!focus?.changedFiles || focus.changedFiles.includes(file));
}

// Bind historical evidence to the checked plan only. JSON from a model or
// saved review cannot supply this symbol, so apply must resolve the base again.
const deletedEvidence = Symbol("verified historical line counts");
type CheckedPlan = ParsedPlan & { [deletedEvidence]?: ReadonlyMap<string, number> };

function checkCleanClaim(plan: ParsedPlan, inspected: Set<string>, focus?: Focus) {
  if (plan.skipped.length || ![...inspected].some(file => inFocus(file, focus) && plan.reason.includes(file))) {
    throw new Error("A clean result must name an inspected file in scope and explain the checks. Report gaps as insufficient_evidence.");
  }
  const missed = focus?.priorityLeads?.filter(path => !inspected.has(path));
  if (missed?.length) throw new Error(`Check these priority leads or report incomplete coverage: ${missed.join(", ")}`);
}

function checkClaims(plan: ParsedPlan, inspected: Set<string>, cwd: string, exclude: string[]) {
  for (const claim of plan.plan.flatMap(item => item.supportiveEvidence)) {
    const file = checkPath(claim.path, cwd, exclude);
    if (!inspected.has(file) || !claim.observation.trim() || !claim.symbol.trim() || claim.startLine > claim.endLine) {
      throw new Error(`Give a specific observation and valid line range in an inspected file: ${file}`);
    }
  }
}

export function checkPlan(value: unknown, focus?: Focus, exclude: string[] = [], cwd = process.cwd()): CheckedPlan {
  validateAgainstSchema(value, planSchema, { schemaName: "Plan" });
  const parsed = value as ParsedPlan;
  if ((parsed.disposition === "propose") !== (parsed.plan.length > 0)) {
    throw new Error("Only a proposal may contain actions. A proposal must contain at least one action.");
  }
  if (!parsed.reason.trim() || parsed.skipped.some(reason => !reason.trim())) {
    throw new Error("Explain the decision and any gaps in coverage.");
  }
  if (!parsed.name.trim()) throw new Error("Name the assessment.");
  const inspected = new Set(parsed.inspected.map(file => checkPath(file, cwd, exclude)));
  if (parsed.disposition === "clean") checkCleanClaim(parsed, inspected, focus);
  checkClaims(parsed, inspected, cwd, exclude);
  for (const item of parsed.plan) {
    if (![item.action, item.why, item.category].every(value => value.trim())) {
      throw new Error("Each action needs a description, reason and category.");
    }
    if (item.steps.some(step => !step.trim()) || item.acceptance.some(check => !check.trim())) {
      throw new Error("Each action needs concrete steps and acceptance checks.");
    }
    for (const name of item.filesInvolved) {
      const file = checkPath(name, cwd, exclude);
      if (!inFocus(file, focus)) throw new Error(`File outside selected paths or change set: ${file}`);
      if (focus?.deleted?.has(file)) throw new Error(`Deleted paths are historical evidence only: ${file}`);
    }
  }
  return focus?.deleted ? { ...parsed, [deletedEvidence]: focus.deleted } : parsed;
}

async function verifyEditPaths(plan: ParsedPlan, root: string) {
  // A new file may sit below a missing directory. Validate each existing
  // ancestor so a missing final path cannot hide an earlier symlink.
  const checked = new Set<string>();
  for (const item of plan.plan) for (const file of item.filesInvolved) {
    const parts = file.replace(/^\.\//, "").split("/");
    for (let i = 0; i < parts.length; i++) {
      const name = parts.slice(0, i + 1).join("/");
      const isFile = i === parts.length - 1;
      if (!isFile && checked.has(name)) continue;
      const { stat } = await inspectWorktreeFile(root, name);
      if (!stat) break;
      if (isFile ? !stat.isFile() : !stat.isDirectory()) {
        throw new Error(`Unsafe edit path or non-file target: ${file}`);
      }
      if (!isFile) checked.add(name);
    }
  }
}

// Read only as far as the last cited line, without trusting the model to
// have opened a file or following symlinks.
async function verifyLines(root: string, file: string, required: number) {
  const { absolute, stat } = await inspectWorktreeFile(root, file);
  if (!stat?.isFile()) throw new Error(`Missing or unsafe evidence file: ${file}`);
  if (!required) return;
  const handle = await fs.open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
  let count = 0;
  let trailing = false;
  try {
    for await (const bytes of handle.createReadStream()) {
      if (bytes.includes(0)) throw new Error(`Cannot verify binary evidence: ${file}`);
      for (const byte of bytes) if (byte === 10) count++;
      trailing = bytes[bytes.length - 1] !== 10;
      if (count >= required) break;
    }
  } finally {
    await handle.close();
  }
  if (count + Number(trailing) < required) throw new Error(`Evidence exceeds the last line in ${file}:${required}`);
}

export async function verifyEvidence(plan: CheckedPlan, cwd: string): Promise<void> {
  const root = await fs.realpath(cwd);
  await verifyEditPaths(plan, root);
  const lines = new Map(plan.inspected.map(name => [name.replace(/^\.\//, ""), 0]));
  for (const item of plan.plan) for (const claim of item.supportiveEvidence) {
    const file = claim.path.replace(/^\.\//, "");
    lines.set(file, Math.max(lines.get(file) ?? 0, claim.endLine));
  }
  for (const [file, required] of lines) {
    const deleted = plan[deletedEvidence]?.get(file);
    if (deleted !== undefined) {
      if (deleted < required) throw new Error(`Missing or out-of-range base evidence for deletion: ${file}`);
      continue;
    }
    await verifyLines(root, file, required);
  }
}

export function assertPlanRisk(plan: ParsedPlan, limit: "low" | "medium" | "high" = "medium") {
  const levels = ["low", "medium", "high"];
  if (plan.plan.some(item => levels.indexOf(item.risk.toLowerCase()) > levels.indexOf(limit))) {
    throw new Error(`Plan exceeds the ${limit} risk limit.`);
  }
}
