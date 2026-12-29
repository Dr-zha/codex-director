const SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /\bsk-[A-Za-z0-9_\-]{12,}\b/g,
  /\b(?:Bearer|Token)\s+[A-Za-z0-9._\-+/=]{12,}\b/gi,
  /(["']?(?:api[_-]?key|openai[_-]?api[_-]?key|codex[_-]?api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|secret|password)["']?\s*[:=]\s*["']?)([^\s"',}\]]{6,})/gi,
];

/**
 * Redacts API keys, bearer tokens, and secret assignments from logs or UI text.
 */
export function redactSecrets(input: string): string {
  if (!input) return input;
  let output = input;
  output = output.replace(SECRET_PATTERNS[0]!, "sk-[REDACTED]");
  output = output.replace(SECRET_PATTERNS[1]!, "Bearer [REDACTED]");
  output = output.replace(SECRET_PATTERNS[2]!, "$1[REDACTED]");
  return output;
}

/**
 * Extracts only scheme + host (without paths/credentials/queries) for safe display.
 */
export function sanitizeEndpointLabel(rawUrl: string | undefined | null): string | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  try {
    const parsed = new URL(rawUrl.trim());
    return `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ""}`;
  } catch {
    return "[custom-endpoint]";
  }
}

export function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n... [truncated ${omitted} chars]`;
}
