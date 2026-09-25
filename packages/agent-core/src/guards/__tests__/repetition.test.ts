import { describe, expect, it } from 'vitest';

import {
  DEFAULT_REPETITION_THRESHOLD,
  isRepetitionDominated,
  REPEATED_RESPONSE_REASON,
  REPETITION_DOMINATED_REASON,
  REPETITION_MIN_STEP_TEXT_LENGTH,
  REPETITION_MIN_TEXT_LENGTH,
  RepetitionGuard,
} from '../repetition.js';

/** A 70-character fragment: longer than the 60-char repeat window. */
const FRAGMENT = 'I will now carefully re-check that same thing one more time for you.\n';

describe('isRepetitionDominated', () => {
  it('detects a fragment echoed until it dominates the response', () => {
    const looped = FRAGMENT.repeat(40);

    expect(looped.length).toBeGreaterThan(REPETITION_MIN_TEXT_LENGTH);
    expect(isRepetitionDominated(looped)).toBe(true);
  });

  it('detects a repeat that does not align to line boundaries', () => {
    const looped = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ0123'.repeat(40);

    expect(isRepetitionDominated(looped)).toBe(true);
  });

  it('is fail-open for short text', () => {
    expect(isRepetitionDominated('')).toBe(false);
    expect(isRepetitionDominated(FRAGMENT.repeat(2))).toBe(false);
  });

  it('leaves ordinary long prose alone', () => {
    const prose = varyingProse(400);

    expect(prose.length).toBeGreaterThan(REPETITION_MIN_TEXT_LENGTH);
    expect(isRepetitionDominated(prose)).toBe(false);
  });

  it('leaves a document with a few repeated headings alone', () => {
    const document = Array.from(
      { length: 8 },
      (_value, index) => `## Section\n\n${varyingProse(80, index)}\n`
    ).join('\n');

    expect(isRepetitionDominated(document)).toBe(false);
  });

  /*
   * The healthy turns this guard used to kill (W0b review).
   *
   * Both are the same accounting error seen twice: the window slides ONE
   * character, so a repeated run is sighted (run length - 59) times, and pricing
   * every sighting at a fresh 60 characters claimed an order of magnitude more
   * repetition than the text contains. Each case states the real coverage so a
   * future change to the ratio can be reasoned about rather than guessed at.
   */
  it('leaves an 80-character horizontal rule alone', () => {
    const rule = '='.repeat(80);
    const answer = `${varyingProse(45)}\n${rule}\n${varyingProse(45)}`;

    // 80 repeated characters in ~700: about 11% of the text, and it used to be
    // priced at 21 sightings x 60 = 1,260 "repeated" characters.
    expect(answer.length).toBeGreaterThan(REPETITION_MIN_TEXT_LENGTH);
    expect(rule.length / answer.length).toBeLessThan(0.2);
    expect(isRepetitionDominated(answer)).toBe(false);
  });

  it('leaves a stack of identical SQL predicate lines alone', () => {
    const predicate = "  and o.status = 'active'";
    const block = `${predicate}\n`.repeat(30);
    const answer = `${varyingProse(110)}\n\nselect * from orders o\nwhere 1 = 1\n${block}\n${varyingProse(110)}`;

    // A generated query really does repeat one predicate thirty times, and the
    // block is a minority of the answer around it.
    expect(block.length / answer.length).toBeLessThan(0.5);
    expect(isRepetitionDominated(answer)).toBe(false);
  });

  it('still catches a repeat that covers most of the answer', () => {
    // The property the coverage rule has to keep: a fragment that really does
    // take up most of the response trips, at a ratio well short of "the whole
    // text". Measured by coverage now, so this is the case that would go quiet
    // if the accounting were loosened too far.
    const echoed = FRAGMENT.repeat(12);
    const answer = `${varyingProse(30)}\n${echoed}`;

    expect(echoed.length / answer.length).toBeLessThan(0.8);
    expect(echoed.length / answer.length).toBeGreaterThan(0.5);
    expect(isRepetitionDominated(answer)).toBe(true);
  });

  it('still catches a block that genuinely does dominate', () => {
    // The same shape, with the prose removed: now the repeat IS the answer, and
    // the guard has to say so. Fixing the false positives must not cost the
    // detector the case it exists for.
    const predicate = "  and o.status = 'active'";
    const answer = `select * from orders o\nwhere 1 = 1\n${`${predicate}\n`.repeat(30)}`;

    expect(isRepetitionDominated(answer)).toBe(true);
  });
});

const WORDS = [
  'grant',
  'ledger',
  'attempt',
  'suspend',
  'window',
  'catalog',
  'receipt',
  'digest',
  'transcript',
  'provider',
  'evidence',
  'checkpoint',
  'lease',
  'artifact',
  'routine',
  'memory',
  'approval',
  'stream',
] as const;

/** Deterministic prose with no 60-character span repeated anywhere. */
function varyingProse(wordCount: number, salt = 0): string {
  let seed = 7 + salt * 31;
  return Array.from({ length: wordCount }, () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return WORDS[seed % WORDS.length] as string;
  }).join(' ');
}

/**
 * A repeated answer long enough to be an answer rather than scaffolding — the
 * shape the cross-step detector exists for.
 */
const STUCK_ANSWER =
  'I have re-checked the ledger and there is nothing further to change: the reservation, the settlement and the sweep all line up exactly as described above.';

/** The same work, twice: one read of one file. */
const READ_NOTES = 'fs.read#16#{"path":"notes"}';

describe('RepetitionGuard', () => {
  it('trips immediately on a repetition-dominated response', () => {
    const guard = new RepetitionGuard();

    expect(guard.observe({ text: FRAGMENT.repeat(40), progress: '' })).toBe(
      REPETITION_DOMINATED_REASON
    );
  });

  it('trips on consecutive identical answers over identical work', () => {
    const guard = new RepetitionGuard();
    const stuck = { text: STUCK_ANSWER, progress: READ_NOTES };

    expect(DEFAULT_REPETITION_THRESHOLD).toBe(3);
    expect(STUCK_ANSWER.length).toBeGreaterThanOrEqual(REPETITION_MIN_STEP_TEXT_LENGTH);
    expect(guard.observe(stuck)).toBeNull();
    expect(guard.observe(stuck)).toBeNull();
    expect(guard.observe(stuck)).toBe(REPEATED_RESPONSE_REASON);
  });

  it('ignores surrounding whitespace when comparing responses', () => {
    const guard = new RepetitionGuard(2);

    expect(guard.observe({ text: STUCK_ANSWER, progress: READ_NOTES })).toBeNull();
    expect(guard.observe({ text: `  ${STUCK_ANSWER}\n`, progress: READ_NOTES })).toBe(
      REPEATED_RESPONSE_REASON
    );
  });

  it('clears the streak on a different response', () => {
    const guard = new RepetitionGuard();
    const first = { text: STUCK_ANSWER, progress: READ_NOTES };
    const second = { text: `${STUCK_ANSWER} Nothing else stands out.`, progress: READ_NOTES };

    guard.observe(first);
    guard.observe(first);
    expect(guard.observe(second)).toBeNull();
    expect(guard.observe(second)).toBeNull();
    expect(guard.observe(second)).toBe(REPEATED_RESPONSE_REASON);
  });

  it('leaves blank responses to the empty-response guard', () => {
    const guard = new RepetitionGuard();

    expect(guard.observe({ text: '', progress: '' })).toBeNull();
    expect(guard.observe({ text: '   ', progress: '' })).toBeNull();
    expect(guard.observe({ text: '\n', progress: '' })).toBeNull();
  });

  it('refuses a threshold that would trip on a first response', () => {
    const guard = new RepetitionGuard(1);
    const stuck = { text: STUCK_ANSWER, progress: READ_NOTES };

    expect(guard.observe(stuck)).toBeNull();
    expect(guard.observe(stuck)).toBe(REPEATED_RESPONSE_REASON);
  });

  /*
   * The third healthy turn from the W0b review: an agent working through a list
   * of files behind one standing preamble. The TEXT is identical every step and
   * the turn is making steady progress, which is exactly what the old check
   * could not tell apart.
   */
  it('does not trip when the same preamble sits in front of different work', () => {
    const guard = new RepetitionGuard();
    const preamble = `Reading the next file in the list before I answer. ${'Nothing surprising so far. '.repeat(3)}`;

    expect(preamble.length).toBeGreaterThanOrEqual(REPETITION_MIN_STEP_TEXT_LENGTH);
    for (const path of ['alpha', 'beta', 'gamma', 'delta']) {
      expect(
        guard.observe({ text: preamble, progress: `fs.read#20#{"path":"${path}"}` })
      ).toBeNull();
    }
  });

  it('does not trip on a repeated line too short to be an answer', () => {
    const guard = new RepetitionGuard();
    const preamble = { text: 'Checking the next one.', progress: READ_NOTES };

    // Same text AND the same work — but 22 characters is a preamble, not a
    // response. The short-text-plus-identical-call case is `CompletedWriteLoopTracker`'s,
    // one layer down, and it looks at the CALL rather than guessing from prose.
    expect(preamble.text.length).toBeLessThan(REPETITION_MIN_STEP_TEXT_LENGTH);
    for (let step = 0; step < 5; step += 1) expect(guard.observe(preamble)).toBeNull();
  });

  it('does not trip when the caller cannot tell what the step did', () => {
    const guard = new RepetitionGuard();
    const unknownWork = { text: STUCK_ANSWER, progress: null };

    // `null` is "cannot tell", and a guard that cannot see progress must not
    // conclude there is none.
    for (let step = 0; step < 5; step += 1) expect(guard.observe(unknownWork)).toBeNull();
  });
});
