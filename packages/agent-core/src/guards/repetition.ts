/**
 * Repetition guard (plan §7 W0b item 11; §3.2 "guards").
 *
 * Ported from hermes-agent@9162ea6 `agent/repetition_guard.py` (95 lines):
 * constants at :28-40, `is_repetition_dominated` at :43-81, the normalized-line
 * fast path at :84-95. Their incident (#86581) is a model in a degenerate
 * repetition loop spending its ENTIRE output budget echoing one fragment — a
 * single turn produced a 60,698-character response delivered as 31 messages.
 *
 * Two detectors, deliberately conservative in the donor's spirit — ordinary
 * prose that reuses a heading, a citation or a similar-looking line must never
 * trip:
 *
 * 1. WITHIN one response: a single long verbatim window (60+ chars) whose
 *    occurrences cover at least half the text. This is the donor's detector.
 * 2. ACROSS steps: the same response text repeated back-to-back. Our loop can
 *    keep stepping after a response the donor's continuation path never sees, so
 *    a model that answers identically step after step burns the step budget
 *    without the intra-response signature ever appearing. `DoomLoopTracker`
 *    (permissions/doom-loop.ts) is the same idea one layer down — it watches
 *    identical TOOL CALLS; this watches identical TEXT, and the two do not
 *    overlap.
 *
 * State is per instance and in-memory only, exactly like `DoomLoopTracker`:
 * no table, no cross-crash persistence.
 */

/**
 * A response must be at least this long before the intra-response check runs at
 * all (donor :28). Short answers can trivially contain repeated tokens and are
 * legitimate.
 */
export const REPETITION_MIN_TEXT_LENGTH = 400;

/**
 * Length of the exact-repeat window (donor :32). A verbatim repeat of this many
 * characters is far beyond ordinary phrasing reuse.
 */
const REPEAT_WINDOW = 60;

/** A window repeating at least this many times is a signal even in short text (donor :36). */
const MIN_REPEAT_COUNT = 5;

/** Repeated windows must cover at least this fraction of the text (donor :40). */
const DOMINANCE_RATIO = 0.5;

/**
 * Characters actually scanned by the sliding window. The donor is Python over a
 * response bounded by one output budget; we can be handed a response an order of
 * magnitude larger, and a one-character step over the whole of it allocates a
 * 60-char substring per position. A repetition loop repeats from early on, so
 * the head is representative — and the dominance ratio is measured against the
 * SCANNED length, so capping never makes the test more eager than the donor's.
 */
const MAX_SCAN_LENGTH = 65_536;

/** Consecutive identical responses that trip the cross-step detector. */
export const DEFAULT_REPETITION_THRESHOLD = 3;

/** The durable reason codes this guard reports; a closed, app-authored vocabulary. */
export const REPETITION_DOMINATED_REASON = 'repetition_dominated_response';
export const REPEATED_RESPONSE_REASON = 'repeated_identical_responses';

/**
 * True when `text` is dominated by verbatim repeated fragments (donor :43-81).
 *
 * Returns false for empty or short input — fail open: the guard never blocks
 * what it cannot confidently judge.
 */
export function isRepetitionDominated(text: string): boolean {
  if (text.length < REPETITION_MIN_TEXT_LENGTH) return false;
  const scanned = text.length > MAX_SCAN_LENGTH ? text.slice(0, MAX_SCAN_LENGTH) : text;
  const length = scanned.length;

  // Fast path: one normalized line duplicated often enough to cover half the
  // text — the most common echo shape, and cheap (donor :84-95).
  if (isLineRepetitionDominated(scanned, length)) return true;

  // General path: fixed-size exact-repeat windows sliding one character at a
  // time, so a loop that does not align to line boundaries is still caught.
  const needed = Math.max(MIN_REPEAT_COUNT, Math.ceil((length * DOMINANCE_RATIO) / REPEAT_WINDOW));
  const counts = new Map<string, number>();
  for (let index = 0; index + REPEAT_WINDOW <= length; index += 1) {
    const window = scanned.slice(index, index + REPEAT_WINDOW);
    const count = (counts.get(window) ?? 0) + 1;
    if (count >= needed) return true;
    counts.set(window, count);
  }
  return false;
}

function isLineRepetitionDominated(text: string, length: number): boolean {
  const counts = new Map<string, number>();
  for (const line of text.split('\n')) {
    const normalized = line.trim();
    if (normalized.length === 0) continue;
    counts.set(normalized, (counts.get(normalized) ?? 0) + 1);
  }
  for (const [line, count] of counts) {
    if (count >= MIN_REPEAT_COUNT && count * line.length >= length * DOMINANCE_RATIO) return true;
  }
  return false;
}

export class RepetitionGuard {
  private readonly threshold: number;
  private previous: string | null = null;
  private streak = 0;

  constructor(threshold: number = DEFAULT_REPETITION_THRESHOLD) {
    this.threshold = Number.isInteger(threshold) && threshold > 1 ? threshold : 2;
  }

  /**
   * Record one response and report the durable reason code when either detector
   * fires, or `null` while the turn is still allowed to continue.
   *
   * Blank responses clear the streak and are otherwise ignored: an empty reply
   * is the empty-response guard's business, and letting blanks chain here would
   * report the wrong cause for the abort.
   */
  observe(text: string): string | null {
    const normalized = text.trim();
    if (normalized.length === 0) {
      this.previous = null;
      this.streak = 0;
      return null;
    }
    if (isRepetitionDominated(text)) {
      this.previous = normalized;
      this.streak = 1;
      return REPETITION_DOMINATED_REASON;
    }
    this.streak = normalized === this.previous ? this.streak + 1 : 1;
    this.previous = normalized;
    return this.streak >= this.threshold ? REPEATED_RESPONSE_REASON : null;
  }
}
