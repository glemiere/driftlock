import { createHash } from "node:crypto";

export type SourceFile = { path: string; text: string };
type Location = { path: string; line: number };
type DuplicateIndex = Map<string, Location>;
export class ScanLimitError extends Error { }
// In-memory evidence for comparing runs. Never include a digest per line in a
// public report, digest or model prompt.
export const cloneWindows = Symbol("matching windows");
export type Signal = Location & {
  rule: string;
  severity: "high" | "medium" | "low";
  message: string;
  fingerprint: string;
  related?: Location;
  endLine?: number;
  size?: number;
  previousSize?: number;
  id?: string;
  [cloneWindows]?: string[];
};

const SOURCE_EXTENSIONS = new Set(
  [
    "js jsx cjs mjs ts tsx cts mts vue svelte astro css scss sass less html",
    "py pyi rb php go rs swift java kt kts scala groovy cs fs fsx",
    "c h cc hh cpp hpp cxx hxx m mm zig dart lua ex exs erl hrl hs",
    "clj cljs r jl pl sql sh bash zsh fish ps1 sol",
  ].join(" ").split(" ")
);

function extension(path: string): string {
  const name = path.replace(/\\/g, "/").toLowerCase();
  const ignored = /(^|\/)(node_modules|vendor|dist|coverage|generated|__generated__|\.venv|\.next|\.nuxt|\.yarn)\//;
  if (ignored.test(name)) return "";
  if (/\.(min|bundle|generated|gen|pb)\.|\.g\.dart$/.test(name)) return "";
  const dot = name.lastIndexOf(".");
  return dot > name.lastIndexOf("/") ? name.slice(dot + 1) : "";
}

export function isSourceFile(path: string): boolean {
  return SOURCE_EXTENSIONS.has(extension(path));
}

export function testFile(file: string) {
  return /(^|\/)(__tests__|tests?|specs?|e2e)\/|(^|\/)test_|(?:^|[\/._-])(?:tests?|spec|e2e)\./i.test(file) ||
    /(?:Test|Spec)s?\.[\w]+$/.test(file);
}

// Configuration can contain unresolved conflicts too. Do not apply code rules
// such as duplicate-block to manifests and lockfiles.
export function isScannable(path: string): boolean {
  const ext = extension(path);
  return SOURCE_EXTENSIONS.has(ext) || /^(ya?ml|jsonc?|toml)$/.test(ext);
}

const LARGE_FILE_LINES = 500;
const BLOCK_LINES = 10;
const MIN_BLOCK_CHARS = 160;
const MIN_DISTINCT_LINES = 5;
export const MAX_SIGNALS = 50_000;

export function fingerprint(...evidence: string[]): string {
  return createHash("sha256").update(evidence.join("\0")).digest("base64url");
}

export function isCopy(item: Signal) {
  return item.rule === "duplicate-block";
}

// Diff scans visit unchanged originals first to point at the edited copy.
// The backlog visits files in path order. Give the same occurrences IDs in
// both views by always leaving the first lexical occurrence unnumbered.
function copyOrigins(signals: Signal[]) {
  const origins = new Map<string, Signal>();
  for (const item of signals) {
    if (!isCopy(item) || !item.related) continue;
    const first = origins.get(item.fingerprint)?.path ?? item.related.path;
    if (item.path < first) origins.set(item.fingerprint, item);
  }
  return origins;
}

function identify(signals: Signal[]): Signal[] {
  const counts = new Map<string, number>();
  const origins = copyOrigins(signals);
  const assign = (item: Signal, path: string) => {
    const key = fingerprint(item.rule, path, item.fingerprint);
    const instance = (counts.get(key) ?? 0) + 1;
    counts.set(key, instance);
    item.id = key.slice(0, 20) + "-" + instance;
  };
  for (const item of origins.values()) assign(item, item.related!.path);
  for (const item of signals) {
    if (origins.get(item.fingerprint) !== item) assign(item, item.path);
  }
  return signals;
}

// Scope these to actual directive syntax. A rule-specific ESLint exception or a
// checked @ts-expect-error is often intentional and shouldn't dominate a scan.
function suppression(line: string): string | undefined {
  const typecheck = /^\/[/*]+\s*(@ts-ignore|@ts-nocheck)\b/.exec(line);
  if (typecheck) return typecheck[1];
  const lint = /(?:^|\s)\/[/*]+\s*(eslint-disable(?:-next-line|-line)?|nolint)(?=\s*(?:$|\*\/|--|\/\/))/.exec(line);
  if (lint) return lint[1];
  const python = /(?:^|\s)#\s*(type:\s*ignore|pyright:\s*ignore|noqa)\s*(?:\[[\w., -]+\])?$/i.exec(line);
  return python?.[1].toLowerCase().replace(/\s+/g, " ");
}

type CodeLine = { line: number; text: string };

function looksLikeImport(line: string): boolean {
  return /^(?:import\b|from\s+\S+\s+import\b|[\w$]+(?:\s+as\s+\w+)?,?$|\}\s+from\b)/.test(line);
}

function findDuplicates(
  path: string,
  code: CodeLine[],
  firstSeen: DuplicateIndex,
  emit: (signal: Signal) => void
): void {
  // Fixed-size windows bound the work per line. Only the first location and
  // digest survive each file. Every indexed window needs 160 characters and
  // each character is used at most ten times, bounding the index by input size.
  let lastMatchEnd = 0;
  let run: Signal | undefined;
  let start = 0;
  for (let i = 0; i + BLOCK_LINES <= code.length; i++) {
    const block = code.slice(i, i + BLOCK_LINES).map((entry) => entry.text);
    const text = block.join("\n");
    if (
      text.length - BLOCK_LINES + 1 < MIN_BLOCK_CHARS ||
      new Set(block).size < MIN_DISTINCT_LINES ||
      block.every(looksLikeImport)
    ) {
      continue;
    }
    const key = fingerprint("duplicate-block", text);
    const line = code[i].line;
    const first = firstSeen.get(key);
    if (!first) {
      firstSeen.set(key, { path, line });
      continue;
    }
    // Ignore self-overlap. A long clone yields a run of overlapping matches,
    // which should produce a single finding even in highly repetitive code.
    if (first.path === path && (i < BLOCK_LINES || first.line > code[i - BLOCK_LINES].line)) {
      continue;
    }
    if (!run || i >= lastMatchEnd) {
      start = i;
      run = {
        rule: "duplicate-block",
        severity: "medium",
        path,
        line,
        related: first,
        fingerprint: key,
        message: "",
        [cloneWindows]: [],
      };
      emit(run);
    }
    lastMatchEnd = i + BLOCK_LINES;
    run[cloneWindows]!.push(key);
    run.size = lastMatchEnd - start;
    run.endLine = code[lastMatchEnd - 1].line;
    run.message = `${run.size} code lines overlap matching blocks. Check whether the copies should change together.`;
  }
}

type Emit = (signal: Signal) => void;

function findConflicts(path: string, lines: string[], emit: Emit) {
  let start = 0;
  let divider = false;
  for (let i = 0; i < lines.length; i++) {
    const content = lines[i].trim();
    if (/^<{7,}(?:\s|$)/.test(content)) {
      start = i + 1;
      divider = false;
    } else if (start && /^={7,}$/.test(content)) {
      divider = true;
    } else if (start && divider && /^>{7,}(?:\s|$)/.test(content)) {
      emit({
        rule: "merge-conflict", severity: "high", path, line: start, endLine: i + 1,
        fingerprint: fingerprint("merge-conflict", path, lines.slice(start, i).join("\n").replace(/\r/g, "")),
        message: `Unresolved merge conflict through line ${i + 1}. Resolve both sides before merging.`,
      });
      start = 0;
    }
  }
}

function inspectCode(path: string, lines: string[], emit: Emit) {
  const code: CodeLine[] = [];
  const pending: Signal[] = [];
  let nonblank = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = i + 1;
    const content = lines[i].trim();
    if (!content) continue;
    nonblank++;
    const comment = /^(\/\/|\/\*|\*\/|\*\s|#|--\s)/.test(content);
    if (!comment) {
      code.push({ line, text: content });
      if (pending.length) {
        const target = fingerprint(content);
        for (const item of pending) item.fingerprint = fingerprint(item.fingerprint, target);
        pending.length = 0;
      }
    }
    const directive = suppression(content);
    if (!directive) continue;
    const item: Signal = {
      rule: "suppression", severity: "medium", path, line,
      fingerprint: fingerprint("suppression", path, directive, comment ? "" : content),
      message: `${directive} bypasses checks. Fix the cause or narrow the exception.`,
    };
    emit(item);
    if (comment && directive !== "@ts-nocheck" && directive !== "eslint-disable") pending.push(item);
  }
  return { code, nonblank };
}

/** Supply files in path order so duplicate locations are consistent across scans. */
export function detectSignals(files: Iterable<SourceFile>, firstSeen: DuplicateIndex = new Map()): Signal[] {
  const signals: Signal[] = [];
  function emit(signal: Signal): void {
    if (signals.length >= MAX_SIGNALS) {
      throw new ScanLimitError(`More than ${MAX_SIGNALS} findings. Narrow the scan with --path.`);
    }
    signals.push(signal);
  }
  for (const { path, text } of files) {
    const lines = text.split("\n");
    if (text.includes("<<<<<<<")) findConflicts(path, lines, emit);
    if (!isSourceFile(path)) continue;
    const { code, nonblank } = inspectCode(path, lines, emit);
    if (nonblank > LARGE_FILE_LINES) {
      emit({
        rule: "large-file", severity: "low", path, line: 1, size: nonblank,
        fingerprint: fingerprint("large-file", path),
        message: `${nonblank} nonblank lines. Check whether this file has multiple responsibilities.`,
      });
    }
    findDuplicates(path, code, firstSeen, emit);
  }
  return identify(signals);
}
