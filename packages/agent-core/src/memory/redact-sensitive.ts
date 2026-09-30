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

import {
  BOUNDARY_MARKER,
  buildDetectionView,
  markerTolerant,
  needsDetectionView,
  renderMasked,
  type Span,
  withoutMarkers,
} from './detection-view.js';

export const REDACTION_SENTINEL = '[redacted]';

/** The part of one match to mask, as offsets into the match: `[start, end)`. */
type MaskRange = readonly [start: number, end: number];

/** Reads a matched string as the reader sees it: the view's markers taken out. */
type Visible = (text: string) => string;

interface SensitivePattern {
  readonly name: string;
  readonly pattern: RegExp;
  /**
   * A BLOCK pattern: a match is `pattern` (the opener) through the first
   * `closer` after it, found by `findBlocks` in one linear pass.
   */
  readonly closer?: RegExp;
  /**
   * Which part of a match is the secret, or `null` when the match is not one
   * after all (a prose continuation, a filesystem path). Absent: all of it.
   * `credential_pair` and the prose form keep their label, so only the value
   * is masked. A shape test reads the match through `visible`.
   */
  readonly maskOf?: (match: RegExpExecArray, visible: Visible) => MaskRange | null;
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
 * The blob's mask: the whole candidate, but only once the shape test says a
 * path is not what produced it (F-66). Shared by the masker and the detector for
 * the same reason {@link proseCredentialMask} is: a detector that fired where
 * the masker would not is how the composer ends up refusing a message that
 * redaction would have let through untouched.
 */
function highEntropyBlobMask(match: RegExpExecArray, visible: Visible): MaskRange | null {
  return isHighEntropyBlob(visible(match[0])) ? [0, match[0].length] : null;
}

/** Does this captured value look like a credential rather than ordinary prose? */
function isCredentialShapedValue(label: string, value: string): boolean {
  if (PROSE_VALUE_CONTINUATIONS.has(value.toLowerCase())) return false;
  if (PROSE_PIN_LABEL_RE.test(label) && PROSE_PIN_VALUE_RE.test(value)) return true;
  return value.length >= PROSE_VALUE_MIN_LENGTH;
}

/**
 * The prose form's mask: the value (with any trailing punctuation, see
 * `PROSE_TRAILING_PUNCTUATION_RE`), and only when it looks like a credential.
 * Shared by the masker and the detector so the two can never disagree about
 * what counts as a credential — a detector that fired on "the password is
 * wrong" would make a reject-style caller unusable.
 */
function proseCredentialMask(match: RegExpExecArray, visible: Visible): MaskRange | null {
  const [whole, label = '', connector = '', captured = ''] = match;
  const punctuation = PROSE_TRAILING_PUNCTUATION_RE.exec(captured)?.[0] ?? '';
  const core = punctuation.length === 0 ? captured : captured.slice(0, -punctuation.length);
  if (!isCredentialShapedValue(visible(label), visible(core))) return null;
  return [label.length + connector.length, whole.length];
}

// Ordered most-specific → most-general. Every pattern carries the global flag so
// every occurrence is masked, not just the first.
const SENSITIVE_PATTERNS: readonly SensitivePattern[] = [
  // PEM private-key blocks (RSA, EC, generic). Mask the whole block, not just
  // the header, so the key body never survives. A block pattern: the header,
  // then the first footer after it (see `findBlocks`), which is exactly what
  // the lazy `-----BEGIN …-----[\s\S]*?-----END …-----` matched, without the
  // lazy body's rescan to the end of the text for every header with no footer
  // after it. That rescan measured 55 ms at the 64 KiB ceiling on M13b's
  // BEGIN-saturated input, and about 390 ms once the text held a footer the
  // plain text could not see, or any character outside Latin-1 (PC7).
  {
    name: 'pem_private_key',
    pattern: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/gu,
    closer: /-----END (?:[A-Z]+ )?PRIVATE KEY-----/gu,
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
    maskOf: (match) => [(match[1] ?? '').length + (match[2] ?? '').length, match[0].length],
  },
  // The same labels in PROSE: `my password is hunter2-wf31`. Gated on the value
  // looking credential-shaped so ordinary sentences survive intact — see the
  // block comment above `PROSE_CREDENTIAL_LABEL`.
  { name: 'credential_prose', pattern: PROSE_CREDENTIAL_RE, maskOf: proseCredentialMask },
  // Long high-entropy base64-ish blobs (32+ chars) — the catch-all for opaque
  // credentials that dodge the shaped patterns above. The candidate run is
  // gated on `isHighEntropyBlob`, because `/` belongs to both this alphabet and
  // every POSIX path; see the block comment above that function (F-66).
  {
    name: 'high_entropy_blob',
    pattern: /\b[A-Za-z0-9+/]{32,}={0,2}\b/gu,
    maskOf: highEntropyBlobMask,
  },
];

const PATTERN_NAMES: readonly string[] = SENSITIVE_PATTERNS.map(({ name }) => name);

/** One way of reading a text: which copies of the patterns, and how a shape test sees a match. */
interface Reading {
  readonly patterns: readonly SensitivePattern[];
  readonly visible: Visible;
}

/** The text as it stands. */
const AS_TYPED: Reading = { patterns: SENSITIVE_PATTERNS, visible: (text) => text };

/**
 * The detection view with boundary markers in it, which every pattern must let
 * through. A view without one reads exactly as typed text does, so it takes
 * `AS_TYPED`'s patterns, which cost less (`readingFor`).
 */
const AS_SEEN: Reading = {
  patterns: SENSITIVE_PATTERNS.map((entry) => ({
    ...entry,
    pattern: markerTolerant(entry.pattern),
    ...(entry.closer === undefined ? {} : { closer: markerTolerant(entry.closer) }),
  })),
  visible: withoutMarkers,
};

function readingFor(viewText: string): Reading {
  return viewText.includes(BOUNDARY_MARKER) ? AS_SEEN : AS_TYPED;
}

/**
 * Each opener through the first closer after it, in one pass: the closer is
 * searched for once per block, from where its opener ends, and when no closer
 * is left the scan stops, because no later opener could have one either.
 */
function findBlocks(opener: RegExp, closer: RegExp, text: string, firstOnly: boolean): Span[] {
  const spans: Span[] = [];
  opener.lastIndex = 0;
  for (let open = opener.exec(text); open !== null; open = opener.exec(text)) {
    closer.lastIndex = open.index + open[0].length;
    const close = closer.exec(text);
    if (close === null) break;
    const end = close.index + close[0].length;
    spans.push({ start: open.index, end });
    if (firstOnly) break;
    opener.lastIndex = end;
  }
  return spans;
}

/** Where the qualifying matches of one pattern fall in `text`, in order. */
function findMasks(
  entry: SensitivePattern,
  text: string,
  firstOnly: boolean,
  visible: Visible
): Span[] {
  const { pattern, closer, maskOf } = entry;
  if (closer !== undefined) return findBlocks(pattern, closer, text, firstOnly);
  const spans: Span[] = [];
  // Fresh lastIndex each scan; patterns are module-level and reused.
  pattern.lastIndex = 0;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    const range = maskOf === undefined ? ([0, match[0].length] as const) : maskOf(match, visible);
    if (range === null) continue;
    spans.push({ start: match.index + range[0], end: match.index + range[1] });
    // A pattern without the global flag would match the same place forever.
    if (firstOnly || !pattern.global) break;
  }
  return spans;
}

/**
 * Spans that are not already the sentinel. Re-masking `[redacted]` would change
 * nothing, and skipping it is what keeps a second pass a clean no-op.
 */
function unmasked(text: string, spans: readonly Span[]): Span[] {
  return spans.filter((span) => text.slice(span.start, span.end) !== REDACTION_SENTINEL);
}

/**
 * The spans in text order, with every overlapping or touching pair merged, so
 * each stretch of secret is replaced by exactly one sentinel.
 */
function unionOf(spans: readonly Span[]): Span[] {
  const sorted = [...spans].sort((left, right) => left.start - right.start);
  const merged: Span[] = [];
  for (const span of sorted) {
    if (span.end <= span.start) continue;
    const last = merged.at(-1);
    if (last !== undefined && span.start <= last.end) {
      merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, span.end) };
    } else {
      merged.push(span);
    }
  }
  return merged;
}

function replaceSpans(text: string, spans: readonly Span[]): string {
  let out = '';
  let cursor = 0;
  for (const span of spans) {
    out += text.slice(cursor, span.start) + REDACTION_SENTINEL;
    cursor = span.end;
  }
  return out + text.slice(cursor);
}

interface MaskPass {
  readonly value: string;
  /** Names of the patterns that changed the text, in pattern order. */
  readonly patterns: readonly string[];
  /** Whether two spans met and were masked as one (see `MAX_ROUNDS`). */
  readonly merged: boolean;
}

// ── Every pattern reads the same text ───────────────────────────────────────
//
// The patterns used to run in order, each over what the last one left. So one
// secret's mask could hide the LABEL of the next: the bearer alphabet takes
// `cafe.orders.Q7mZ4kWp9.password=`, `=` padding included, and the credential
// pair then found no `password=` in front of `Winter-bookings-2026`, which
// survived (PC10, SECRET-MASK-4). Detection never had the problem: it asks
// each pattern about the unmasked text.
//
// So the mask asks the same question. Every pattern searches the same unmasked
// reading, the spans they find are merged where they overlap or touch, and the
// text is replaced once. No pattern's mask can hide another pattern's label,
// whichever order they are listed in. Where no two matches meet, the result is
// byte for byte what the patterns in order produced.

/**
 * Where every pattern would mask `text`, read the way `reading` reads it, and
 * the names of the patterns that found something, in pattern order. A span
 * that is already the sentinel is not counted (see `unmasked`).
 */
function spansOf(
  text: string,
  reading: Reading,
  trim: (span: Span) => Span = (span) => span
): { readonly spans: Span[]; readonly patterns: string[]; readonly merged: boolean } {
  const found: Span[] = [];
  const patterns: string[] = [];
  for (const entry of reading.patterns) {
    const spans = unmasked(text, findMasks(entry, text, false, reading.visible).map(trim));
    if (spans.length === 0) continue;
    found.push(...spans);
    patterns.push(entry.name);
  }
  const spans = unionOf(found);
  return { spans, patterns, merged: spans.length < found.length };
}

/** Every pattern over the text as it is, masked once with the union of their spans. */
function maskPlain(value: string): MaskPass {
  const { spans, patterns, merged } = spansOf(value, AS_TYPED);
  return { value: spans.length === 0 ? value : replaceSpans(value, spans), patterns, merged };
}

/**
 * The same patterns over the text as a reader sees it (see `detection-view.ts`),
 * with the union of their matches masked over the ORIGINAL span it came from,
 * hidden characters inside it included. `null` when the view finds nothing to
 * mask.
 */
function maskThroughView(value: string): MaskPass | null {
  const view = buildDetectionView(value);
  if (view.text === value) return null;
  const { spans, patterns, merged } = spansOf(view.text, readingFor(view.text), (span) =>
    withoutTrailingMarkers(view.text, span)
  );
  if (patterns.length === 0) return null;
  return { value: renderMasked(value, view, spans, REDACTION_SENTINEL), patterns, merged };
}

/**
 * A match may end on a marker, since every atom lets markers follow it. The
 * hidden gap it stands for lies outside the secret, so it stays in the text.
 */
function withoutTrailingMarkers(text: string, span: Span): Span {
  let { end } = span;
  while (end > span.start && text.charAt(end - 1) === BOUNDARY_MARKER) end -= 1;
  return end === span.end ? span : { start: span.start, end };
}

/** Pattern names from either pass, in pattern order and without repeats. */
function inPatternOrder(...passes: readonly (readonly string[])[]): string[] {
  const fired = new Set(passes.flat());
  return PATTERN_NAMES.filter((name) => fired.has(name));
}

/** One round: through the view when the text needs it, then as it stands. */
function maskRound(value: string): MaskPass {
  const seen = needsDetectionView(value) ? maskThroughView(value) : null;
  const plain = maskPlain(seen?.value ?? value);
  if (seen === null) return plain;
  return {
    value: plain.value,
    patterns: inPatternOrder(seen.patterns, plain.patterns),
    merged: seen.merged || plain.merged,
  };
}

// A merged mask can end where a value pattern, reading the masked text, would
// run on and take the sentinel as part of a value:
// `password=Fjord-Quill-4417.-----BEGIN PRIVATE KEY-----…` ends the pair's
// value at the header's space and the block's mask at its footer, so one round
// leaves `password=[redacted]. Leads`, and masking that again would take
// `[redacted].` as a new value. So a round that merged spans is read again,
// until one merges nothing. A round that merged nothing is final, as a pass
// always was, so text whose matches never meet takes one round as before. A
// round that finds anything leaves the text shorter or with less of it
// unmasked, so the rounds end; no known text needs a third, and the bound
// keeps a crafted one linear.
const MAX_ROUNDS = 4;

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
 *
 * Text with a hidden character in it (SECRET-MASK-2) is masked twice over:
 * first through the detection view, which joins a key the hidden character
 * split, then as it stands, which keeps every match the plain text makes on
 * its own — a zero-width space is also a word break, and the view drops the
 * boundary it made. Text without one takes only the second pass, unchanged.
 * A round that merged two masks is read once more (see `MAX_ROUNDS`).
 */
export function redactSensitiveDetailed(value: string): RedactionOutcome {
  let round = maskRound(value);
  const fired = [round.patterns];
  for (let count = 1; count < MAX_ROUNDS && round.merged; count += 1) {
    const again = maskRound(round.value);
    if (again.patterns.length === 0) break;
    round = again;
    fired.push(again.patterns);
  }
  const patterns = inPatternOrder(...fired);
  return { value: round.value, redacted: patterns.length > 0, patterns: Object.freeze(patterns) };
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
 * Names of the patterns with at least one qualifying match. The prose form and
 * the blob ask their shape gate rather than a bare `test`, so detect and mask
 * agree: a detector that fired on "the password is wrong", or on a path, would
 * refuse at admission a prompt the masker would have left whole.
 */
function detectedNames(text: string, reading: Reading): string[] {
  return reading.patterns
    .filter((entry) => findMasks(entry, text, true, reading.visible).length > 0)
    .map(({ name }) => name);
}

/**
 * Detect (do not mask) secret-like shapes. Returns the NAMES of patterns that
 * fired; the matched substring itself is never returned. Callers that must
 * reject rather than redact (e.g. a page-edit gate, the credential gate at run
 * admission) use this; the capture path uses {@link redactSensitive}. It reads
 * the same detection view the mask does, so the gate sees what the mask sees.
 */
export function containsSensitiveData(value: string): SensitiveDetectionResult {
  const plain = detectedNames(value, AS_TYPED);
  const view = needsDetectionView(value) ? buildDetectionView(value).text : value;
  const matched =
    view === value ? plain : inPatternOrder(plain, detectedNames(view, readingFor(view)));
  return { hit: matched.length > 0, matched: Object.freeze([...matched]) };
}
