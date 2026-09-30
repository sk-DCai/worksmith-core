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
 *    occurrences COVER at least half the text. This is the donor's detector.
 * 2. ACROSS steps: the same response text repeated back-to-back while the step
 *    does the same work. Our loop can keep stepping after a response the donor's
 *    continuation path never sees, so a model that answers identically step
 *    after step burns the step budget without the intra-response signature ever
 *    appearing. `CompletedWriteLoopTracker` (permissions/doom-loop.ts) is the same
 *    idea one layer down — it watches identical completed WRITES; this watches
 *    identical TEXT, and the two do not overlap.
 * 3. ACROSS calls: the same tool call, with the same input, coming back with the
 *    same result ({@link RepeatedCallTracker}, RG-1). It never stops the turn;
 *    the step runner adds a short note to the model's copy of that result
 *    (`turn-loop/repeated-call-notes.ts`).
 *
 * BOTH DETECTORS WERE MEASURING THE WRONG THING (W0b review, finding on
 * repetition false positives), and in the same direction — they counted
 * SIGHTINGS of a repeat rather than asking whether the turn was actually going
 * in circles:
 *
 *  - the intra-response window slides one character at a time, so an 80-character
 *    run of `=` produces 21 sightings of the same 60-character window; pricing
 *    each at a fresh 60 characters claimed 1,260 characters of "repetition" out
 *    of 80 actually there. Measured trips came in at 1.5-7% real repetition. A
 *    horizontal rule, or a stack of identical SQL predicate lines, killed a
 *    healthy turn. {@link repeatedCoverage} now counts each character ONCE;
 *  - the cross-step check compared TEXT alone, so three steps that read three
 *    DIFFERENT files behind the same one-line preamble looked exactly like a
 *    model stuck saying the same thing. It now additionally requires that the
 *    step did the SAME WORK, and that the repeated text is long enough to be an
 *    answer rather than scaffolding.
 *
 * State is per instance and in-memory only, exactly like `CompletedWriteLoopTracker`:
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

/**
 * How long a repeated step response must be before it counts toward the
 * cross-step streak.
 *
 * A one-line preamble — "Let me check the next file." — is scaffolding, not an
 * answer, and a model emitting the same preamble over three steps while reading
 * three different files is doing exactly what it was asked to. Requiring a real
 * answer's worth of text is the cheap half of not calling that a loop; the
 * expensive half is the no-progress condition beside it.
 *
 * Well under {@link REPETITION_MIN_TEXT_LENGTH}: the intra-response detector
 * needs 400 characters to see a pattern INSIDE one answer, while repeating a
 * whole answer verbatim across steps is a signal at a much smaller size. The
 * short-text case this leaves uncovered — the same brief line plus the same tool
 * call, over and over — is {@link RepeatedCallTracker}'s (a note to the model)
 * and, when that call is a write, `CompletedWriteLoopTracker`'s too.
 */
export const REPETITION_MIN_STEP_TEXT_LENGTH = 120;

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
  //
  // TWO PASSES, because the sliding window over-reports by design. A window that
  // occurs at positions 0..20 has 21 sightings of 60 characters each and covers
  // 80 characters of text. The first pass counts sightings — cheap, and a
  // NECESSARY condition, since n sightings can never cover more than n × 60. The
  // second pass measures what those sightings actually cover, which is the
  // SUFFICIENT one. Pricing a sighting at a fresh 60 characters (as this did) is
  // what turned a horizontal rule into a repetition-dominated response.
  const dominant = Math.ceil(length * DOMINANCE_RATIO);
  const needed = Math.max(MIN_REPEAT_COUNT, Math.ceil(dominant / REPEAT_WINDOW));
  const counts = new Map<string, number>();
  for (let index = 0; index + REPEAT_WINDOW <= length; index += 1) {
    const window = scanned.slice(index, index + REPEAT_WINDOW);
    counts.set(window, (counts.get(window) ?? 0) + 1);
  }
  // Positions are collected only for windows that cleared the cheap bound, so
  // the second pass holds nothing for the overwhelming majority of a response.
  const starts = new Map<string, number[]>();
  for (let index = 0; index + REPEAT_WINDOW <= length; index += 1) {
    const window = scanned.slice(index, index + REPEAT_WINDOW);
    if ((counts.get(window) ?? 0) < needed) continue;
    const positions = starts.get(window);
    if (positions === undefined) starts.set(window, [index]);
    else positions.push(index);
  }
  for (const positions of starts.values()) {
    if (repeatedCoverage(positions) >= dominant) return true;
  }
  return false;
}

/**
 * Characters this window's occurrences actually cover — every character counted
 * ONCE, however many overlapping windows contain it.
 *
 * `starts` arrives ascending (it is built by a left-to-right scan), so the
 * occurrences are merged in one pass: each one contributes only the part of
 * itself that reaches past the merged run so far.
 */
function repeatedCoverage(starts: readonly number[]): number {
  let covered = 0;
  let mergedEnd = -1;
  for (const start of starts) {
    const end = start + REPEAT_WINDOW;
    covered += end - Math.max(start, mergedEnd);
    mergedEnd = end;
  }
  return covered;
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

/** One step, as the cross-step detector reads it. */
export interface RepetitionObservation {
  /** The model-visible answer this step produced. */
  readonly text: string;
  /**
   * What this step DID — a fingerprint of the work it started, or `null` when
   * the caller cannot tell.
   *
   * It is what separates a loop from progress. Three steps that read three
   * different files behind the same one-line preamble produce identical TEXT and
   * three different fingerprints, and the difference is the whole answer to
   * "is this turn getting anywhere". `null` reads as "cannot tell", which
   * resets the streak: a guard that cannot see progress must not assume there is
   * none.
   */
  readonly progress: string | null;
}

export class RepetitionGuard {
  private readonly threshold: number;
  private previous: string | null = null;
  private previousProgress: string | null = null;
  private streak = 0;

  constructor(threshold: number = DEFAULT_REPETITION_THRESHOLD) {
    this.threshold = Number.isInteger(threshold) && threshold > 1 ? threshold : 2;
  }

  /**
   * Record one step and report the durable reason code when either detector
   * fires, or `null` while the turn is still allowed to continue.
   *
   * Blank responses clear the streak and are otherwise ignored: an empty reply
   * is the empty-response guard's business, and letting blanks chain here would
   * report the wrong cause for the abort.
   *
   * The cross-step streak advances only when ALL THREE hold: the text repeats
   * verbatim, the step did the same work as the last one, and the repeated text
   * is long enough to be an answer. Any one of them failing is evidence the turn
   * is still going somewhere, and resets the streak to this step.
   */
  observe(input: RepetitionObservation): string | null {
    const normalized = input.text.trim();
    if (normalized.length === 0) {
      this.previous = null;
      this.previousProgress = null;
      this.streak = 0;
      return null;
    }
    if (isRepetitionDominated(input.text)) {
      this.previous = normalized;
      this.previousProgress = input.progress;
      this.streak = 1;
      return REPETITION_DOMINATED_REASON;
    }
    const sameText = normalized === this.previous;
    const sameWork =
      input.progress !== null &&
      this.previousProgress !== null &&
      input.progress === this.previousProgress;
    const longEnough = normalized.length >= REPETITION_MIN_STEP_TEXT_LENGTH;
    this.streak = sameText && sameWork && longEnough ? this.streak + 1 : 1;
    this.previous = normalized;
    this.previousProgress = input.progress;
    return this.streak >= this.threshold ? REPEATED_RESPONSE_REASON : null;
  }
}

/**
 * The identical call that first carries {@link REPEATED_CALL_NOTE}: the 3rd.
 * Two identical calls can be an honest re-check; a third that comes back the
 * same is the inv-t02 shape (one inspect_output call made 58 times, RG-1).
 */
export const REPEATED_CALL_NOTE_FROM = 3;

/** Added to the model's copy of an identical call's result. Plain words, for the model only. */
export const REPEATED_CALL_NOTE =
  'Note from Worksmith: you have already made this exact call with the same input and got the same result. Use the result you already have, or try something different.';

/**
 * The note for a repeated LOOK (`inspect_output`, INSPECT-IMG-1). "Try something
 * different" is wrong advice there: in inv-t02 r1 the model read it as "look
 * again with other options", and a look shows the same picture however it is
 * asked for. So this one says the picture is unchanged and to use what was seen.
 */
export const REPEATED_LOOK_NOTE =
  'Note from Worksmith: you have already made this exact call with the same input and got the same result. Looking again shows the same picture, so it will not tell you anything new. Use what you already saw and wrote down, and carry on with the job.';

/** One completed tool call, as {@link RepeatedCallTracker} reads it. */
export interface RepeatedCallObservation {
  readonly toolName: string;
  /** The call's input, normalised so equal inputs compare equal (canonical JSON). */
  readonly input: string;
  /** The call's result, normalised the same way. */
  readonly result: string;
}

/**
 * Counts IDENTICAL calls: the same tool, the same input, and the same result as
 * the last call with that tool and input. A changed result (a status check that
 * moved on) restarts that call's count, so it is never "the same call again".
 * Each tool and input is counted on its own, so two calls that alternate are
 * both caught.
 *
 * It only reports; it never blocks or refuses a call. In-memory, per instance.
 */
export class RepeatedCallTracker {
  private readonly last = new Map<string, { readonly result: string; readonly count: number }>();

  /** Record one call in order; true when its result should carry the note. */
  observe(call: RepeatedCallObservation): boolean {
    const key = `${call.toolName}\n${call.input}`;
    const previous = this.last.get(key);
    const count = previous?.result === call.result ? previous.count + 1 : 1;
    this.last.set(key, { result: call.result, count });
    return count >= REPEATED_CALL_NOTE_FROM;
  }
}
