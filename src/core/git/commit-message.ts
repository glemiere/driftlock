function normalizeCommitSubjectPart(value: string): string {
  return value.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
}

function stripTrailingCommitPunctuation(value: string): string {
  return value.replace(/[\s:;,.!-]+$/g, "").trim();
}

function stripTrailingCommitPeriod(value: string): string {
  return value.replace(/[\s.]+$/g, "").trim();
}

function truncateCommitSubject(value: string, maxLength = 120): string {
  const normalized = normalizeCommitSubjectPart(value);
  if (normalized.length <= maxLength) return normalized;
  if (maxLength <= 3) return normalized.slice(0, maxLength);
  return `${normalized.slice(0, maxLength - 3).trimEnd()}...`;
}

export function buildCommitMessage(args: {
  auditorName: string;
  planName: string | null;
  actions: string[];
}): string {
  const fallback = `[driftlock] ${args.auditorName} plan`;
  const rawPrefix = normalizeCommitSubjectPart(args.planName ?? "");
  const prefix = rawPrefix.length > 0 ? rawPrefix : fallback;

  const rawAction = normalizeCommitSubjectPart(args.actions[0] ?? "");
  const action = stripTrailingCommitPeriod(rawAction);

  let subject = prefix;

  if (action.length > 0) {
    const normalizedPrefix = normalizeCommitSubjectPart(prefix);
    const colonIndex = normalizedPrefix.indexOf(":");
    const hasSuffix =
      colonIndex >= 0 && normalizedPrefix.slice(colonIndex + 1).trim().length > 0;

    if (hasSuffix) {
      subject = normalizedPrefix;
    } else {
      const cleanPrefix = stripTrailingCommitPunctuation(normalizedPrefix);
      subject = cleanPrefix.length > 0 ? `${cleanPrefix}: ${action}` : `${fallback}: ${action}`;
    }

    const remaining = Math.max(0, args.actions.length - 1);
    if (remaining > 0) {
      subject = `${subject} (+${remaining} more)`;
    }
  }

  return truncateCommitSubject(subject);
}
