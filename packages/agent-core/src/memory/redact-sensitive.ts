// Provenance: ported from revsmith memory/write/redact-sensitive.ts. The donor
// DETECTS secret-like shapes so a write can be rejected. W4 (D11) instead MASKS
// them: evidence text is scrubbed in the capture/projection path so raw secrets
// never reach the durable store, while the surrounding prose is preserved. The
// pattern set is the donor's, widened with the ambient credential shapes the
// donor left to its detector's caller (bearer headers, `password=` pairs, long
// high-entropy blobs).
//
// A masked substring is replaced by a fixed sentinel; the original secret is
// never echoed back into logs, error envelopes, or the returned string.

const REDACTION_SENTINEL = '[redacted]';

interface SensitivePattern {
  readonly name: string;
  readonly pattern: RegExp;
}

// Ordered most-specific → most-general. Every pattern carries the global flag so
// `String.replace` masks every occurrence, not just the first.
const SENSITIVE_PATTERNS: readonly SensitivePattern[] = [
  // PEM private-key blocks (RSA, EC, generic). Mask the whole block, not just
  // the header, so the key body never survives.
  {
    name: 'pem_private_key',
    pattern:
      /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z]+ )?PRIVATE KEY-----/gu,
  },
  // JWT: three base64url segments; head starts with `eyJ`.
  {
    name: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu,
  },
  // Bearer authorization headers.
  { name: 'bearer', pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{8,}={0,2}/giu },
  // Provider-shaped keys: `sk-`/`pk-`/`rk-` then 16+ url-safe chars.
  { name: 'provider_key', pattern: /\b[sprk]k-[A-Za-z0-9_-]{16,}\b/gu },
  // Slack tokens: xoxb-, xoxp-, xoxa-, xoxr-, xoxs-.
  { name: 'slack_token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/gu },
  // GitHub token family: classic + fine-grained PATs, OAuth/app tokens.
  {
    name: 'github_token',
    pattern: /\b(?:github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{20,})\b/gu,
  },
  // AWS access key id: AKIA + 16 base32-ish chars.
  { name: 'aws_access_key_id', pattern: /\bAKIA[0-9A-Z]{16}\b/gu },
  // `password=...` / `secret: ...` / `token=...` inline credential pairs. The
  // key label is preserved so the redaction stays legible; only the value is
  // masked.
  {
    name: 'credential_pair',
    pattern:
      /\b(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|auth)\b(\s*[=:]\s*)("[^"]+"|'[^']+'|[^\s"',]+)/giu,
  },
  // Long high-entropy base64-ish blobs (32+ chars) — the catch-all for opaque
  // credentials that dodge the shaped patterns above.
  { name: 'high_entropy_blob', pattern: /\b[A-Za-z0-9+/]{32,}={0,2}\b/gu },
];

/**
 * Mask secret-like substrings in free text. Preserves surrounding prose;
 * replaces each detected secret with a fixed sentinel. `credential_pair` keeps
 * its key label (`password=[redacted]`) so redacted text stays readable.
 * Idempotent: masking an already-masked string is a no-op.
 */
export function redactSensitive(value: string): string {
  let out = value;
  for (const { name, pattern } of SENSITIVE_PATTERNS) {
    // Fresh lastIndex each pass; patterns are module-level and reused.
    pattern.lastIndex = 0;
    if (name === 'credential_pair') {
      out = out.replace(
        pattern,
        (_match, key: string, sep: string) => `${key}${sep}${REDACTION_SENTINEL}`
      );
    } else {
      out = out.replace(pattern, REDACTION_SENTINEL);
    }
  }
  return out;
}

export interface SensitiveDetectionResult {
  readonly hit: boolean;
  readonly matched: readonly string[];
}

/**
 * Detect (do not mask) secret-like shapes. Returns the NAMES of patterns that
 * fired; the matched substring itself is never returned. Callers that must
 * reject rather than redact (e.g. a page-edit gate) use this; the capture path
 * uses {@link redactSensitive}.
 */
export function containsSensitiveData(value: string): SensitiveDetectionResult {
  const matched: string[] = [];
  for (const { name, pattern } of SENSITIVE_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(value)) matched.push(name);
  }
  return { hit: matched.length > 0, matched: Object.freeze([...matched]) };
}
