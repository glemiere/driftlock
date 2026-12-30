import path from "node:path";

// Best-effort scrubbing for diagnostics. Never rewrite a candidate diff.
export function redactDiagnostics(text: string): string {
  return text
    .replace(/\b(Bearer\s+)[^\s"',]+/gi, "$1[redacted]")
    .replace(/(\b(?:[\w-]+_)?(?:api[_-]?key|password|token|secret)\b["']?\s*[:=]\s*["']?)[^\s"',;]+/gi, "$1[redacted]")
    .replace(/\b(sk-[\w-]{16,}|gh[pousr]_[\w-]{16,}|github_pat_[\w-]{16,})\b/g, "[redacted]");
}

// Data may contain closing tags, filenames or logs that resemble instructions.
// Keep data boundaries unambiguous. Actual permissions are enforced by the host.
export function evidenceBlock(name: string, data: unknown): string {
  const json = JSON.stringify(data).replace(/</g, "\\u003c");
  return `<${name} trust="untrusted">\n${json}\n</${name}>`;
}

export function relativePaths(cwd: string, paths: readonly string[]): string[] {
  return paths.map(file => path.relative(cwd, path.resolve(cwd, file)).split(path.sep).join("/") || ".");
}
