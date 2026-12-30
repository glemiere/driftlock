import { createHash } from "node:crypto";

export type SourceFile = { path: string; text: string };
type Location = { path: string; line: number };
export type DuplicateIndex = Map<string, Location>;
export class ScanLimitError extends Error {}
export type Signal = Location & {
  rule: string;
  severity: "high" | "medium" | "low";
  message: string;
  fingerprint: string;
  related?: Location;
};

const SOURCE_EXTENSIONS = new Set(
  [
    "js jsx cjs mjs ts tsx cts mts vue svelte astro css scss sass less html",
    "py pyi rb php go rs swift java kt kts scala groovy cs fs fsx",
    "c h cc hh cpp hpp cxx hxx m mm zig dart lua ex exs erl hrl hs",
    "clj cljs r jl pl sql sh bash zsh fish ps1 sol",
  ].join(" ").split(" ")
);

export function isSourceFile(path: string): boolean {
  const name = path.replace(/\\/g, "/").toLowerCase();
  const ignored = /(^|\/)(node_modules|vendor|dist|coverage|generated|__generated__|\.venv|\.next|\.nuxt|\.yarn)\//;
  if (ignored.test(name)) return false;
  if (/\.(min|bundle|generated|gen|pb)\.|\.g\.dart$/.test(name)) return false;
  const dot = name.lastIndexOf(".");
  return dot > name.lastIndexOf("/") && SOURCE_EXTENSIONS.has(name.slice(dot + 1));
}

const LARGE_FILE_LINES = 500;
const BLOCK_LINES = 10;
const MIN_BLOCK_CHARS = 160;
const MIN_DISTINCT_LINES = 5;
export const MAX_SIGNALS = 50_000;

function fingerprint(...evidence: string[]): string {
  return createHash("sha256").update(evidence.join("\0")).digest("base64url");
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
  firstSeen: Map<string, Location>,
  emit: (signal: Signal) => void
): void {
  // Fixed-size windows bound the work per line. Only the first location and
  // digest survive each file. Every indexed window needs 160 characters and
  // each character is used at most ten times, bounding the index by input size.
  let lastMatchEnd = 0;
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
    if (i >= lastMatchEnd) {
      emit({
        rule: "duplicate-block",
        severity: "medium",
        path,
        line,
        related: first,
        fingerprint: key,
        message: `At least ${BLOCK_LINES} lines match another block. Check whether the copies should change together.`,
      });
    }
    lastMatchEnd = i + BLOCK_LINES;
  }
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
    const code: CodeLine[] = [];
    let nonblank = 0;
    let conflictStart = 0;
    let divider = false;
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = i + 1;
      const content = lines[i].trim();
      if (!content) continue;
      nonblank++;
      if (/^<{7,}(?:\s|$)/.test(content)) {
        conflictStart = line;
        divider = false;
      } else if (conflictStart && /^={7,}$/.test(content)) {
        divider = true;
      } else if (conflictStart && divider && /^>{7,}(?:\s|$)/.test(content)) {
        emit({
          rule: "merge-conflict",
          severity: "high",
          path,
          line: conflictStart,
          fingerprint: fingerprint(
            "merge-conflict",
            path,
            lines.slice(conflictStart, i).join("\n").replace(/\r/g, "")
          ),
          message: `Unresolved merge conflict through line ${line}. Resolve both sides before merging.`,
        });
        conflictStart = 0;
      }

      const directive = suppression(content);
      if (directive) {
        emit({
          rule: "suppression",
          severity: "medium",
          path,
          line,
          fingerprint: fingerprint("suppression", path, directive),
          message: `${directive} bypasses checks. Fix the cause or narrow the exception.`,
        });
      }
      if (!/^(\/\/|\/\*|\*\/|\*\s|#|--\s)/.test(content)) code.push({ line, text: content });
    }
    if (nonblank > LARGE_FILE_LINES) {
      emit({
        rule: "large-file",
        severity: "low",
        path,
        line: 1,
        fingerprint: fingerprint("large-file", path),
        message: `${nonblank} nonblank lines. Check whether this file has multiple responsibilities.`,
      });
    }
    findDuplicates(path, code, firstSeen, emit);
  }
  return signals;
}
