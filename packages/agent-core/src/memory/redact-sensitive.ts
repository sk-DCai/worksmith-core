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

export const REDACTION_SENTINEL = '[redacted]';

interface SensitivePattern {
  readonly name: string;
  readonly pattern: RegExp;
  /**
   * A cheap, semantics-preserving necessary condition for the pattern to match
   * at all. When present and false, the pattern is skipped — it could not have
   * matched, so the result is identical and only the cost changes.
   *
   * This exists because M13b put the pattern set on the RUN ADMISSION hot path
   * (every prompt is swept before any durable row is written). At the 64 KiB
   * ceiling every pattern is linear and sub-3 ms except `pem_private_key`,
   * whose lazy body rescans to end-of-input once per unterminated `-----BEGIN`.
   * An input saturated with BEGIN headers and no END measured 55 ms; with the
   * guard, 0.06 ms.
   */
  readonly requires?: (value: string) => boolean;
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
// of ordinary prose ("is 12 characters long") rather than a secret. It is also
// what keeps the short benign continuations — "wrong", "that", "on", "up" —
// safe without any wordlist at all.
const PROSE_VALUE_MIN_LENGTH = 6;
// A PIN's canonical form is a short digit run, which the length floor above
// would let through. Bounded so "my PIN is 4 digits long" stays untouched.
const PROSE_PIN_LABEL_RE = /^pins?$/iu;
const PROSE_PIN_VALUE_RE = /^\d{4,12}$/u;

// ── Which way the shape test fails ───────────────────────────────────────────
//
// This gate used to additionally require a NON-LETTER in the value, on the
// reasoning that "a credential is not a plain English word". The reasoning holds
// for the words it was written against and fails for the thing it was guarding:
// a passphrase is all letters. Measured live, one session, same grammar —
// "the database password is Tr0ub4dor&3" masked everywhere, while
// "the staging password is correcthorsebattery" landed in `memory_items.content`,
// both FTS indexes, the digest snapshot, and the evidence rows in plaintext.
// The value's character class was the whole difference.
//
// So the gate is inverted: after an explicit credential label, a long-enough
// value masks UNLESS it is a recognised prose continuation. The error costs are
// not symmetric. Over-redacting writes "[redacted]" into one memory row the user
// can see and edit; under-redacting writes a live credential into two full-text
// SEARCH indexes. When the outcomes are that lopsided the default belongs on the
// safe side, and the burden of enumeration belongs on the benign case.
//
// The cost is real and accepted: an unlisted continuation over-redacts, so
// "the password is stored in 1Password" would read "the password is [redacted]
// in 1Password" if `stored` were missing below. English is open and this list is
// closed, so that will happen occasionally. It degrades toward silence, not
// toward disclosure.
//
// Entries are matched lowercased against the value with trailing sentence
// punctuation already stripped, so a full stop cannot defeat one. The value
// capture is a single whitespace-delimited token, so a multi-word continuation
// is decided by its FIRST word: "the password is the same as before" is judged
// on "the" and never reaches this list.
const PROSE_VALUE_CONTINUATIONS: ReadonlySet<string> = new Set([
  // Non-secret technical values that plausibly follow one of these labels.
  // These predate the inversion; each would otherwise clear the floor on its
  // own ("the auth is oauth2").
  '2fa',
  'base64',
  'oauth1',
  'oauth2',
  'sha1',
  'sha256',
  'sha512',
  'utf-8',
  'v1',
  'v2',
  'v3',
  // Adverbs that can only be modifying the real predicate. The value capture
  // takes one token, so "the password is probably fine" hands this gate
  // "probably" and never sees "fine".
  'already',
  'always',
  'apparently',
  'definitely',
  'never',
  'possibly',
  'probably',
  'usually',
  // Verdicts — the answer to "is the password right?".
  'bad',
  'correct',
  'fine',
  'good',
  'incorrect',
  'invalid',
  'ok',
  'okay',
  'right',
  'valid',
  'wrong',
  // State and lifecycle.
  'blank',
  'broken',
  'changed',
  'different',
  'disabled',
  'empty',
  'enabled',
  'expired',
  'locked',
  'missing',
  'new',
  'old',
  'optional',
  'pending',
  'permanent',
  'ready',
  'required',
  'reset',
  'revoked',
  'rotated',
  'rotating',
  'same',
  'set',
  'temporary',
  'unchanged',
  'unknown',
  'unset',
  'updated',
  'working',
  // How it is held, and how exposed it is.
  'compromised',
  'confidential',
  'encrypted',
  'generated',
  'hashed',
  'insecure',
  'leaked',
  'plaintext',
  'private',
  'public',
  'random',
  'safe',
  'secure',
  'sensitive',
  'strong',
  'unique',
  'unsafe',
  'weak',
  // Heads of a "where it lives" / "what it amounts to" phrase. Only the head is
  // captured, so "stored in 1Password" is decided by "stored".
  'anything',
  'attached',
  'available',
  'documented',
  'elsewhere',
  'everything',
  'hidden',
  'nothing',
  'nowhere',
  'saved',
  'shared',
  'something',
  'somewhere',
  'stored',
  'unavailable',
  'whatever',
  'written',
]);

// ── The catch-all blob, and why it had to learn what a path is ───────────────
//
// `high_entropy_blob` is the last pattern in the set: 32+ characters from the
// base64 alphabet, the net for opaque credentials that dodge the eight shaped
// patterns above it. `/` is IN that alphabet, and it is also the separator in
// every POSIX path — so `/Users/someone/Documents/Projects/some/deep/path/file`
// is a 50-character run of `[A-Za-z0-9+/]` and matched. Live, seven of seven
// prompts naming an absolute path were intercepted by the composer's
// send-as-typed confirmation (F-66). A gate that fires on the ordinary act of
// naming a file is the wall D-18 refused to ship, arriving by another route.
//
// The fix is not a narrower alphabet. Dropping `/` would throw away the blobs
// that contain one — AWS secret access keys are the obvious family — for a
// pattern that is already the last line rather than the first.
//
// So the candidate run is unchanged and a SHAPE TEST decides what it was. The
// discriminator is structural, not statistical: in a path, `/` separates
// word-shaped segments; in a blob, `/` is noise at a random position. A blob
// therefore carries at least one long UNBROKEN run, and a path does not:
//
//   - 32 unbroken characters is a blob outright. That is the whole of a hex
//     digest or a single-case token, neither of which the mixed-class test
//     below would recognise, and no path segment is a 32-character word.
//   - 20 unbroken characters is a blob when that run mixes digits with both
//     letter cases. A long path segment is still a WORD — `Documents`,
//     `AuthenticationServices`, `DerivedData` — and words do not do that.
//
// The cost, stated rather than implied: a blob whose slashes fall so that no
// run reaches 20 mixed characters is missed. For a 32-character blob that is
// roughly one in ten. This pattern already misses every base64URL token, whose
// `-` and `_` are outside the alphabet entirely, so the catch-all was never
// exhaustive — and the eight shaped patterns above it are what carry recall.
//
// Cost on the hot path is one extra linear scan of the matched substring, with
// no nested quantifier and no alternation: the D-18 measurement (this set runs
// on RUN ADMISSION, at a 64 KiB ceiling) is the reason that is a constraint and
// not a detail.

/** An unbroken base64 run — the same alphabet minus the path separator. */
const BLOB_UNBROKEN_RUN_PATTERN = /[A-Za-z0-9+]{20,}/gu;
/** An unbroken run this long is a blob whatever characters it uses. */
const BLOB_SOLID_RUN_LENGTH = 32;
const BLOB_RUN_DIGIT_PATTERN = /\d/u;
const BLOB_RUN_LOWER_PATTERN = /[a-z]/u;
const BLOB_RUN_UPPER_PATTERN = /[A-Z]/u;

/** Was this base64-alphabet run a credential, or somebody naming a file? */
function isHighEntropyBlob(candidate: string): boolean {
  BLOB_UNBROKEN_RUN_PATTERN.lastIndex = 0;
  for (
    let found = BLOB_UNBROKEN_RUN_PATTERN.exec(candidate);
    found !== null;
    found = BLOB_UNBROKEN_RUN_PATTERN.exec(candidate)
  ) {
    const run = found[0];
    if (run.length >= BLOB_SOLID_RUN_LENGTH) return true;
    if (
      BLOB_RUN_DIGIT_PATTERN.test(run) &&
      BLOB_RUN_LOWER_PATTERN.test(run) &&
      BLOB_RUN_UPPER_PATTERN.test(run)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Mask high-entropy blobs, reporting whether anything matched. Shared by the
 * masker and the detector for the same reason {@link maskProseCredentials} is:
 * a detector that fired where the masker would not is how the composer ends up
 * refusing a message that redaction would have let through untouched.
 */
function maskHighEntropyBlobs(
  value: string,
  pattern: RegExp
): { readonly out: string; readonly hit: boolean } {
  let hit = false;
  pattern.lastIndex = 0;
  const out = value.replace(pattern, (match: string) => {
    if (!isHighEntropyBlob(match)) return match;
    hit = true;
    return REDACTION_SENTINEL;
  });
  return { out, hit };
}

/** Does this captured value look like a credential rather than ordinary prose? */
function isCredentialShapedValue(label: string, value: string): boolean {
  if (PROSE_VALUE_CONTINUATIONS.has(value.toLowerCase())) return false;
  if (PROSE_PIN_LABEL_RE.test(label) && PROSE_PIN_VALUE_RE.test(value)) return true;
  return value.length >= PROSE_VALUE_MIN_LENGTH;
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
    // The pattern cannot match without its closing marker; see `requires`.
    requires: (value) => value.includes('-----END'),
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
  // credentials that dodge the shaped patterns above. The candidate run is
  // gated on `isHighEntropyBlob`, because `/` belongs to both this alphabet and
  // every POSIX path; see the block comment above that function (F-66).
  { name: 'high_entropy_blob', pattern: /\b[A-Za-z0-9+/]{32,}={0,2}\b/gu },
];

export interface RedactionOutcome {
  /** The masked text. Identical to the input when nothing matched. */
  readonly value: string;
  readonly redacted: boolean;
  /**
   * NAMES of the patterns that actually changed the text — never the matched
   * substring, and never the sentinel's neighbourhood. Same discipline as
   * {@link containsSensitiveData}: a caller may say WHAT kind of secret it
   * masked without republishing the secret to say it.
   */
  readonly patterns: readonly string[];
}

/**
 * Mask secret-like substrings and report what was masked. The reporting exists
 * because the mask used to be silent: a write could alter the content it was
 * handed, succeed, and tell no one — so the assistant went on describing the
 * value as stored verbatim while the row read `[redacted]`. A caller that must
 * account for a write it did not watch needs the outcome, not just the text.
 *
 * A pattern is reported only when this call changed something, so a second pass
 * over already-masked text reports a clean `redacted: false` rather than
 * re-announcing a mask applied upstream.
 */
export function redactSensitiveDetailed(value: string): RedactionOutcome {
  let out = value;
  const patterns: string[] = [];
  for (const { name, pattern, requires } of SENSITIVE_PATTERNS) {
    if (requires !== undefined && !requires(out)) continue;
    const before = out;
    // Fresh lastIndex each pass; patterns are module-level and reused.
    pattern.lastIndex = 0;
    if (name === 'credential_pair') {
      out = out.replace(
        pattern,
        (_match, key: string, sep: string) => `${key}${sep}${REDACTION_SENTINEL}`
      );
    } else if (name === 'credential_prose') {
      out = maskProseCredentials(out).out;
    } else if (name === 'high_entropy_blob') {
      out = maskHighEntropyBlobs(out, pattern).out;
    } else {
      out = out.replace(pattern, REDACTION_SENTINEL);
    }
    if (out !== before) patterns.push(name);
  }
  return { value: out, redacted: patterns.length > 0, patterns: Object.freeze(patterns) };
}

/**
 * Mask secret-like substrings in free text. Preserves surrounding prose;
 * replaces each detected secret with a fixed sentinel. `credential_pair` keeps
 * its key label (`password=[redacted]`) so redacted text stays readable.
 * Idempotent: masking an already-masked string is a no-op.
 */
export function redactSensitive(value: string): string {
  return redactSensitiveDetailed(value).value;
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
  for (const { name, pattern, requires } of SENSITIVE_PATTERNS) {
    if (requires !== undefined && !requires(value)) continue;
    pattern.lastIndex = 0;
    // The prose form is grammar PLUS a value-shape gate; a bare `test` would
    // report a hit on "the password is wrong" and make a reject-style caller
    // unusable. Ask the shared matcher instead, so detect and mask agree.
    if (name === 'credential_prose') {
      if (maskProseCredentials(value).hit) matched.push(name);
      continue;
    }
    // Same reason, one pattern over: the blob candidate is only a blob once the
    // shape test says a path is not what produced it (F-66). A bare `test` here
    // would refuse a prompt at admission that the masker would have left whole.
    if (name === 'high_entropy_blob') {
      if (maskHighEntropyBlobs(value, pattern).hit) matched.push(name);
      continue;
    }
    if (pattern.test(value)) matched.push(name);
  }
  return { hit: matched.length > 0, matched: Object.freeze([...matched]) };
}
