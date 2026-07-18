const SECRET_PATTERNS: readonly RegExp[] = [
  /\b(?:sk|pk|api|token|secret)[-_][A-Za-z0-9._-]{8,}\b/giu,
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*\b/giu,
  /\b[A-Za-z0-9+/]{32,}={0,2}\b/gu,
];

export function redactSecrets(value: string): string {
  return SECRET_PATTERNS.reduce(
    (redacted, pattern) => redacted.replace(pattern, '[REDACTED]'),
    value
  );
}
