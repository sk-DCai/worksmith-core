// Provenance: ported from revsmith memory/write/redact-sensitive.ts. The donor
// DETECTS secret-like shapes so a write can be rejected. W4 (D11) instead MASKS
// them: evidence text is scrubbed in the capture/projection path so raw secrets
// never reach the durable store, while the surrounding prose is preserved. The
// pattern set is the donor's, widened with the ambient credential shapes the
// donor left to its detector's caller (bearer headers, `password=` pairs, long
// high-entropy blobs) and with the PROSE credential form (`my password is …`),
// which is how a credential actually arrives when a user teaches one in chat.
//
// A masked substring is replaced by a fixed sentinel; the original secret is
// never echoed back into logs, error envelopes, or the returned string.

const REDACTION_SENTINEL = '[redacted]';

interface SensitivePattern {
  readonly name: string;
  readonly pattern: RegExp;
}

// ── The prose credential form ────────────────────────────────────────────────
//
// `credential_pair` below covers the MACHINE spelling (`password=hunter2`).
// Nobody types that into a chat: they type "my password is hunter2". Since this
// control exists to catch credentials taught in NATURAL LANGUAGE, the prose form
// is the primary case, and it went unmasked while a provider-shaped key in the
// same sentence was caught (WF-31, observed live on the evidence lane).
//
// The whole difficulty is precision. "the password is on the sticky note" and
// "the password is wrong" are ordinary sentences, and masking them yields
// "the password is [redacted]" — which has DESTROYED information rather than
// protected it. So the grammar is only half the test: the captured value must
// also LOOK like a credential (see `isCredentialShapedValue`).

const PROSE_CREDENTIAL_LABEL = String.raw`(?:password|passwd|pwd|passphrase|secret|token|auth|pin|(?:api|access)[\s_-]?keys?)`;
// "is" / "was" / "'s", optionally softened ("is now", "is set to").
const PROSE_CREDENTIAL_CONNECTOR = String.raw`(?:\s+(?:is|was)|['’]s)(?:\s+(?:now|currently|still|actually))?(?:\s+set\s+to)?\s+`;
// One whitespace-delimited token. Trailing sentence punctuation is trimmed back
// off in the replacer so "my password is hunter2." keeps its full stop.
const PROSE_CREDENTIAL_VALUE = String.raw`[^\s"',]+`;
const PROSE_CREDENTIAL_RE = new RegExp(
  String.raw`\b(${PROSE_CREDENTIAL_LABEL})(${PROSE_CREDENTIAL_CONNECTOR})(${PROSE_CREDENTIAL_VALUE})`,
  'giu'
);

// Trailing sentence punctuation is stripped BEFORE the shape test, so
// "the token is expired." is judged on "expired" and stays untouched. It is NOT
// restored after a mask: a password may genuinely end in `!`, and re-emitting
// that character would publish the last character of the secret. The masked
// clause loses its full stop; the secret loses all of itself, which is the
// trade this function exists to make.
// `]` is deliberately absent: the sentinel itself ends in one, and trimming it
// would make a second pass re-wrap an already-masked value.
const PROSE_TRAILING_PUNCTUATION_RE = /[.!?;:)]+$/u;
// Shortest value worth masking. Below this, a token is almost always a fragment
// of ordinary prose ("is 12 characters long") rather than a secret.
const PROSE_VALUE_MIN_LENGTH = 6;
// A credential is not a plain English word: it carries a digit, separator, or
// other non-letter. This one test rejects the whole benign-prose family
// ("wrong", "missing", "incorrect", "expired") without a wordlist.
const PROSE_VALUE_NON_LETTER_RE = /[^\p{L}]/u;
// A PIN's canonical form is a short digit run, which the length floor above
// would let through. Bounded so "my PIN is 4 digits long" stays untouched.
const PROSE_PIN_LABEL_RE = /^pins?$/iu;
const PROSE_PIN_VALUE_RE = /^\d{4,12}$/u;
// Well-known NON-secret values that plausibly follow one of these labels. Each
// would otherwise clear the shape test on a digit alone ("the auth is oauth2").
const PROSE_VALUE_DENYLIST: ReadonlySet<string> = new Set([
  'oauth1',
  'oauth2',
  'base64',
  'sha1',
  'sha256',
  'sha512',
  'utf-8',
  '2fa',
  'v1',
  'v2',
  'v3',
]);

/** Does this captured value look like a credential rather than ordinary prose? */
function isCredentialShapedValue(label: string, value: string): boolean {
  if (PROSE_VALUE_DENYLIST.has(value.toLowerCase())) return false;
  if (PROSE_PIN_LABEL_RE.test(label) && PROSE_PIN_VALUE_RE.test(value)) return true;
  return value.length >= PROSE_VALUE_MIN_LENGTH && PROSE_VALUE_NON_LETTER_RE.test(value);
}

/**
 * Mask prose-form credential values, reporting whether anything matched. Shared
 * by the masker and the detector so the two can never disagree about what counts
 * as a credential — a detector that fired on "the password is wrong" would make
 * a reject-style caller unusable.
 */
function maskProseCredentials(value: string): { readonly out: string; readonly hit: boolean } {
  let hit = false;
  PROSE_CREDENTIAL_RE.lastIndex = 0;
  const out = value.replace(
    PROSE_CREDENTIAL_RE,
    (match: string, label: string, connector: string, captured: string) => {
      const punctuation = PROSE_TRAILING_PUNCTUATION_RE.exec(captured)?.[0] ?? '';
      const core = punctuation.length === 0 ? captured : captured.slice(0, -punctuation.length);
      if (!isCredentialShapedValue(label, core)) return match;
      hit = true;
      return `${label}${connector}${REDACTION_SENTINEL}`;
    }
  );
  return { out, hit };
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
  // The same labels in PROSE: `my password is hunter2-wf31`. Gated on the value
  // looking credential-shaped so ordinary sentences survive intact — see the
  // block comment above `PROSE_CREDENTIAL_LABEL`.
  { name: 'credential_prose', pattern: PROSE_CREDENTIAL_RE },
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
    } else if (name === 'credential_prose') {
      out = maskProseCredentials(out).out;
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
    // The prose form is grammar PLUS a value-shape gate; a bare `test` would
    // report a hit on "the password is wrong" and make a reject-style caller
    // unusable. Ask the shared matcher instead, so detect and mask agree.
    if (name === 'credential_prose') {
      if (maskProseCredentials(value).hit) matched.push(name);
      continue;
    }
    if (pattern.test(value)) matched.push(name);
  }
  return { hit: matched.length > 0, matched: Object.freeze([...matched]) };
}
